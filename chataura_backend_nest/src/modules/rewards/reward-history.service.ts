import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RedisService } from '../../common/redis/redis.service';
import {
  CASH_COMMISSION_TITLE,
  LEDGER_REWARD_TYPES,
  RECHARGE_GIFT_TITLE,
  REWARD_CATEGORIES,
  ROCKET_TITLE,
  RewardCategory,
  RewardCursor,
  SOURCE_CASH,
  SOURCE_LEDGER,
  SOURCE_RECHARGE_GIFT,
  SOURCE_RECHARGE_LEVEL,
  SOURCE_ROCKET,
  cashSubtitle,
  decodeCursor,
  encodeCursor,
  includesCategory,
  includesRocket,
  ledgerSubtitle,
  ledgerTypesFor,
  periodStarts,
  rechargeGiftSubtitle,
  rechargeLevelSubtitle,
  rechargeLevelTitle,
  rocketSubtitle,
  sameTimeRule,
} from './reward-history.rules';

type RewardRow = {
  src: number;
  id: bigint;
  created_at: Date;
  created_at_text: string;
  type: string;
  title: string | null;
  meta: Prisma.JsonValue;
  coins: bigint;
  gems: bigint;
  xp: number;
  frame_id: bigint | null;
  frame_name: string | null;
  frame_days: number | null;
  frame_image_url: string | null;
  frame_animation_url: string | null;
  rocket_room_id: string | null;
  rocket_rank: number | null;
  rocket_kind: string | null;
  bar_id: bigint | null;
  bar_name: string | null;
  bar_days: number | null;
  bar_image_url: string | null;
  bar_animation_url: string | null;
  cash_paise: bigint;
  forever: boolean;
};

type Totals = {
  coins: number;
  gems: number;
  xp: number;
  frames: number;
  entry_bars: number;
  cash_paise: number;
};
const emptyTotals = (): Totals => ({
  coins: 0,
  gems: 0,
  xp: 0,
  frames: 0,
  entry_bars: 0,
  cash_paise: 0,
});

/** Columns the ledger / rocket branches don't have (entry bar, cash, forever). */
const NO_EXTRAS = Prisma.sql`NULL::bigint AS bar_id, NULL::text AS bar_name, NULL::int AS bar_days,
  NULL::text AS bar_image_url, NULL::text AS bar_animation_url, 0::bigint AS cash_paise,
  false AS forever`;

const SUMMARY_TTL_SECONDS = 60;

/** Party tier id stored in ledger meta (number or numeric string), else null. */
const tierIdOf = (m: Record<string, unknown> | null): string | null => {
  const v = m?.tier_id;
  if (typeof v === 'number' && Number.isInteger(v)) return String(v);
  if (typeof v === 'string' && /^\d+$/.test(v)) return v;
  return null;
};

/** Gems a ledger reward row granted (only party-room / host-hour gem rewards carry them). */
const gemsExpr = Prisma.sql`CASE WHEN type IN ('PARTY_GEMS', 'HOST_HOURLY_GEMS')
  THEN COALESCE((meta->>'gems_delta')::bigint, 0) ELSE 0 END`;

@Injectable()
export class RewardHistoryService {
  private readonly logger = new Logger(RewardHistoryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  /**
   * One page of the user's rewards, newest first. The summary comes with the first page only.
   */
  async history(
    userId: bigint,
    opts: {
      cursor?: string | null;
      limit?: number;
      category: RewardCategory | null;
      tzOffsetMinutes: number;
      fresh?: boolean;
      /** App understands recharge gifts, entry bars and cash card rows. */
      v2?: boolean;
    },
  ) {
    const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 20) || 20, 1), 50);
    const cursor = decodeCursor(opts.cursor);
    const rows = await this.pageRows(
      userId,
      opts.category,
      cursor,
      limit + 1,
      opts.v2 === true,
    );
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;

    const items = await this.toItems(page);
    const last = page[page.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeCursor({
            at: last.created_at_text,
            src: last.src,
            id: last.id.toString(),
          })
        : null;

    return {
      items,
      next_cursor: nextCursor,
      summary: cursor
        ? null
        : await this.summary(userId, opts.tzOffsetMinutes, opts.fresh === true),
    };
  }

  private async pageRows(
    userId: bigint,
    category: RewardCategory | null,
    cursor: RewardCursor | null,
    take: number,
    v2: boolean,
  ): Promise<RewardRow[]> {
    const branches: Prisma.Sql[] = [];
    const types = ledgerTypesFor(category);

    if (types.length) {
      branches.push(Prisma.sql`(
        SELECT ${SOURCE_LEDGER}::int AS src, ct.id, ct.created_at,
               ct.created_at::text AS created_at_text, ct.type, ct.title, ct.meta,
               ct.coin_amount AS coins,
               CASE WHEN ct.type IN ('PARTY_GEMS', 'HOST_HOURLY_GEMS')
                    THEN COALESCE((ct.meta->>'gems_delta')::bigint, 0) ELSE 0 END AS gems,
               0 AS xp, NULL::bigint AS frame_id, NULL::text AS frame_name,
               NULL::int AS frame_days, NULL::text AS frame_image_url,
               NULL::text AS frame_animation_url, NULL::uuid AS rocket_room_id,
               NULL::int AS rocket_rank, NULL::text AS rocket_kind, ${NO_EXTRAS}
        FROM coin_transactions ct
        WHERE ct.user_id = ${userId}
          AND ct.type IN (${Prisma.join(types)})
          AND ct.status = 'success'
          ${this.cursorFilter(Prisma.sql`ct.created_at`, Prisma.sql`ct.id`, SOURCE_LEDGER, cursor)}
        ORDER BY ct.created_at DESC, ct.id DESC
        LIMIT ${take}
      )`);
    }

    if (includesRocket(category)) {
      // Rank = position among the launch's winners (rewards are created in rank order).
      branches.push(Prisma.sql`(
        SELECT ${SOURCE_ROCKET}::int AS src, rr.id, rl.created_at,
               rl.created_at::text AS created_at_text, 'ROCKET_REWARD' AS type,
               NULL::text AS title, NULL::jsonb AS meta,
               rr.coins::bigint AS coins, 0::bigint AS gems, rr.xp,
               rr.frame_id, COALESCE(rr.frame_name, f.name) AS frame_name,
               rr.frame_days, f.image_url AS frame_image_url,
               f.animation_url AS frame_animation_url, rl.room_id AS rocket_room_id,
               CASE WHEN rr.kind = 'LUCKY' THEN NULL
                    ELSE COALESCE(rr.rank, (SELECT COUNT(*)::int FROM rocket_rewards o
                      WHERE o.launch_id = rr.launch_id AND o.id <= rr.id)) END AS rocket_rank,
               rr.kind AS rocket_kind, ${NO_EXTRAS}
        FROM rocket_rewards rr
        JOIN rocket_launches rl ON rl.id = rr.launch_id
        LEFT JOIN frames f ON f.id = rr.frame_id
        WHERE rr.user_id = ${userId}
          ${this.cursorFilter(Prisma.sql`rl.created_at`, Prisma.sql`rr.id`, SOURCE_ROCKET, cursor)}
        ORDER BY rl.created_at DESC, rr.id DESC
        LIMIT ${take}
      )`);
    }

    if (includesCategory(category, 'recharge', v2)) {
      // First / big recharge gifts. frame_days / entry_bar_days 0 = already owned for good.
      branches.push(Prisma.sql`(
        SELECT ${SOURCE_RECHARGE_GIFT}::int AS src, l.id, l.created_at,
               l.created_at::text AS created_at_text, 'RECHARGE_GIFT' AS type,
               NULL::text AS title, jsonb_build_object('amount_inr', l.amount_inr) AS meta,
               0::bigint AS coins, 0::bigint AS gems, 0 AS xp,
               l.frame_id, f.name AS frame_name, NULLIF(l.frame_days, 0) AS frame_days,
               f.image_url AS frame_image_url, f.animation_url AS frame_animation_url,
               NULL::uuid AS rocket_room_id, NULL::int AS rocket_rank, NULL::text AS rocket_kind,
               l.entry_bar_id AS bar_id, b.name AS bar_name,
               NULLIF(l.entry_bar_days, 0) AS bar_days, b.image_url AS bar_image_url,
               b.animation_url AS bar_animation_url, 0::bigint AS cash_paise, false AS forever
        FROM recharge_reward_lots l
        LEFT JOIN frames f ON f.id = l.frame_id
        LEFT JOIN entry_bars b ON b.id = l.entry_bar_id
        WHERE l.user_id = ${userId} AND l.status = 'granted'
          ${this.cursorFilter(Prisma.sql`l.created_at`, Prisma.sql`l.id`, SOURCE_RECHARGE_GIFT, cursor)}
        ORDER BY l.created_at DESC, l.id DESC
        LIMIT ${take}
      )`);
      // Recharge levels: items are given for good.
      branches.push(Prisma.sql`(
        SELECT ${SOURCE_RECHARGE_LEVEL}::int AS src, g.id, g.created_at,
               g.created_at::text AS created_at_text, 'RECHARGE_LEVEL' AS type,
               NULL::text AS title,
               jsonb_build_object('level', g.level, 'total_inr', g.total_inr) AS meta,
               0::bigint AS coins, 0::bigint AS gems, 0 AS xp,
               g.frame_id, f.name AS frame_name, NULL::int AS frame_days,
               f.image_url AS frame_image_url, f.animation_url AS frame_animation_url,
               NULL::uuid AS rocket_room_id, NULL::int AS rocket_rank, NULL::text AS rocket_kind,
               g.entry_bar_id AS bar_id, b.name AS bar_name, NULL::int AS bar_days,
               b.image_url AS bar_image_url, b.animation_url AS bar_animation_url,
               0::bigint AS cash_paise, true AS forever
        FROM recharge_level_grants g
        LEFT JOIN frames f ON f.id = g.frame_id
        LEFT JOIN entry_bars b ON b.id = g.entry_bar_id
        WHERE g.user_id = ${userId}
          ${this.cursorFilter(Prisma.sql`g.created_at`, Prisma.sql`g.id`, SOURCE_RECHARGE_LEVEL, cursor)}
        ORDER BY g.created_at DESC, g.id DESC
        LIMIT ${take}
      )`);
    }

    if (includesCategory(category, 'cash', v2)) {
      // Cash card commission (rupees) from friends' recharges.
      branches.push(Prisma.sql`(
        SELECT ${SOURCE_CASH}::int AS src, c.id, c.created_at,
               c.created_at::text AS created_at_text, 'CASH_COMMISSION' AS type,
               NULL::text AS title, jsonb_build_object('level', c.level) AS meta,
               0::bigint AS coins, 0::bigint AS gems, 0 AS xp,
               NULL::bigint AS frame_id, NULL::text AS frame_name, NULL::int AS frame_days,
               NULL::text AS frame_image_url, NULL::text AS frame_animation_url,
               NULL::uuid AS rocket_room_id, NULL::int AS rocket_rank, NULL::text AS rocket_kind,
               NULL::bigint AS bar_id, NULL::text AS bar_name, NULL::int AS bar_days,
               NULL::text AS bar_image_url, NULL::text AS bar_animation_url,
               c.amount_paise AS cash_paise, false AS forever
        FROM cash_card_ledger c
        WHERE c.user_id = ${userId} AND c.kind = 'EARN' AND c.amount_paise > 0
          ${this.cursorFilter(Prisma.sql`c.created_at`, Prisma.sql`c.id`, SOURCE_CASH, cursor)}
        ORDER BY c.created_at DESC, c.id DESC
        LIMIT ${take}
      )`);
    }

    if (!branches.length) return [];
    return this.prisma.$queryRaw<RewardRow[]>`
      SELECT * FROM (${Prisma.join(branches, ' UNION ALL ')}) r
      ORDER BY r.created_at DESC, r.src DESC, r.id DESC
      LIMIT ${take}`;
  }

  /** Rows strictly after [cursor] in (created_at DESC, src DESC, id DESC) order. */
  private cursorFilter(
    at: Prisma.Sql,
    id: Prisma.Sql,
    src: number,
    cursor: RewardCursor | null,
  ): Prisma.Sql {
    if (!cursor) return Prisma.empty;
    const c = Prisma.sql`${cursor.at}::timestamptz`;
    switch (sameTimeRule(src, cursor)) {
      case 'all':
        return Prisma.sql`AND ${at} <= ${c}`;
      case 'none':
        return Prisma.sql`AND ${at} < ${c}`;
      default:
        return Prisma.sql`AND ${at} <= ${c}
          AND (${at} < ${c} OR ${id} < ${BigInt(cursor.id)})`;
    }
  }

  /** Shapes rows for the app; room names and stay minutes are looked up once per page. */
  private async toItems(rows: RewardRow[]) {
    const meta = (r: RewardRow) =>
      r.meta && typeof r.meta === 'object' && !Array.isArray(r.meta)
        ? (r.meta as Record<string, unknown>)
        : null;

    const roomIds = new Set<string>();
    const tierIds = new Set<string>();
    for (const r of rows) {
      const m = meta(r);
      const roomId =
        r.rocket_room_id ?? (typeof m?.room_id === 'string' ? m.room_id : null);
      if (roomId) roomIds.add(roomId);
      const tierId = tierIdOf(m);
      if (tierId) tierIds.add(tierId);
    }
    const [rooms, tiers] = await Promise.all([
      roomIds.size
        ? this.prisma.room.findMany({
            where: { id: { in: [...roomIds] } },
            select: { id: true, title: true },
          })
        : Promise.resolve([]),
      tierIds.size
        ? this.prisma.partyRoomBonusTier.findMany({
            where: {
              id: {
                in: [...tierIds].filter((t) => /^\d+$/.test(t)).map(BigInt),
              },
            },
            select: { id: true, durationMinutes: true },
          })
        : Promise.resolve([]),
    ]);
    const roomName = new Map(rooms.map((r) => [r.id, r.title]));
    const tierMinutes = new Map(
      tiers.map((t) => [t.id.toString(), t.durationMinutes]),
    );

    const frameOf = (r: RewardRow) =>
      r.frame_id != null
        ? {
            id: Number(r.frame_id),
            name: r.frame_name,
            days: r.frame_days,
            forever: r.forever,
            image_url: r.frame_image_url,
            animation_url: r.frame_animation_url,
          }
        : null;
    const barOf = (r: RewardRow) =>
      r.bar_id != null
        ? {
            id: Number(r.bar_id),
            name: r.bar_name,
            days: r.bar_days,
            forever: r.forever,
            image_url: r.bar_image_url,
            animation_url: r.bar_animation_url,
          }
        : null;
    const base = (r: RewardRow) => ({
      coins: Number(r.coins),
      gems: Number(r.gems),
      xp: r.xp,
      frame: frameOf(r),
      entry_bar: barOf(r),
      cash_paise: Number(r.cash_paise),
      created_at: r.created_at.toISOString(),
    });

    return rows.map((r) => {
      if (r.src === SOURCE_RECHARGE_GIFT || r.src === SOURCE_RECHARGE_LEVEL) {
        const m = meta(r);
        const level = r.src === SOURCE_RECHARGE_LEVEL ? Number(m?.level) : null;
        return {
          id: `${r.src === SOURCE_RECHARGE_GIFT ? 'rgift' : 'rlevel'}_${r.id}`,
          category: 'recharge' as const,
          type: r.type,
          title: level != null ? rechargeLevelTitle(level) : RECHARGE_GIFT_TITLE,
          subtitle:
            level != null
              ? rechargeLevelSubtitle(m?.total_inr)
              : rechargeGiftSubtitle(m?.amount_inr),
          ...base(r),
        };
      }
      if (r.src === SOURCE_CASH) {
        return {
          id: `cash_${r.id}`,
          category: 'cash' as const,
          type: r.type,
          title: CASH_COMMISSION_TITLE,
          subtitle: cashSubtitle(meta(r)?.level),
          ...base(r),
        };
      }
      const createdAt = r.created_at.toISOString();
      if (r.src === SOURCE_ROCKET) {
        const room = r.rocket_room_id
          ? (roomName.get(r.rocket_room_id) ?? null)
          : null;
        return {
          id: `rocket_${r.id}`,
          category: 'rocket' as const,
          type: 'ROCKET_REWARD',
          title: ROCKET_TITLE,
          subtitle: rocketSubtitle(room, r.rocket_rank, r.rocket_kind === 'LUCKY'),
          coins: Number(r.coins),
          gems: 0,
          xp: r.xp,
          frame:
            r.frame_id != null
              ? {
                  id: Number(r.frame_id),
                  name: r.frame_name,
                  days: r.frame_days,
                  image_url: r.frame_image_url,
                  animation_url: r.frame_animation_url,
                }
              : null,
          entry_bar: null,
          cash_paise: 0,
          created_at: createdAt,
        };
      }
      const m = meta(r);
      const def = LEDGER_REWARD_TYPES[r.type];
      const room =
        typeof m?.room_id === 'string'
          ? (roomName.get(m.room_id) ?? null)
          : null;
      const minutes =
        tierIdOf(m) != null ? (tierMinutes.get(tierIdOf(m)!) ?? null) : null;
      return {
        id: `ledger_${r.id}`,
        category: def?.category ?? 'bonuses',
        type: r.type,
        title: def?.title ?? r.title ?? 'Reward',
        subtitle: ledgerSubtitle(r.type, r.title, m, {
          roomName: room,
          minutes,
        }),
        coins: Number(r.coins),
        gems: Number(r.gems),
        xp: 0,
        frame: null,
        entry_bar: null,
        cash_paise: 0,
        created_at: createdAt,
      };
    });
  }

  /**
   * Today / this month / all-time totals plus per-category totals. Cached briefly per user and
   * time zone; pull-to-refresh passes fresh=true.
   */
  private async summary(
    userId: bigint,
    tzOffsetMinutes: number,
    fresh: boolean,
  ) {
    const key = `rewards:summary:v2:${userId}:${tzOffsetMinutes}`;
    const client = this.redis.getClient();
    if (!fresh) {
      const cached = await client.get(key).catch(() => null);
      if (cached) {
        try {
          return JSON.parse(cached) as unknown;
        } catch {
          // fall through and rebuild
        }
      }
    }
    const built = await this.buildSummary(userId, tzOffsetMinutes);
    await client
      .set(key, JSON.stringify(built), 'EX', SUMMARY_TTL_SECONDS)
      .catch((e: unknown) => this.logger.warn(`summary cache: ${String(e)}`));
    return built;
  }

  private async buildSummary(userId: bigint, tzOffsetMinutes: number) {
    const { today, month } = periodStarts(new Date(), tzOffsetMinutes);
    const types = ledgerTypesFor(null);
    const [ledger, rocket, extras] = await Promise.all([
      this.prisma.$queryRaw<
        Array<{
          type: string;
          n: number;
          coins: bigint;
          gems: bigint;
          coins_today: bigint;
          gems_today: bigint;
          coins_month: bigint;
          gems_month: bigint;
        }>
      >`
        SELECT type, COUNT(*)::int AS n,
               COALESCE(SUM(coin_amount), 0)::bigint AS coins,
               COALESCE(SUM(${gemsExpr}), 0)::bigint AS gems,
               COALESCE(SUM(coin_amount) FILTER (WHERE created_at >= ${today}), 0)::bigint AS coins_today,
               COALESCE(SUM(${gemsExpr}) FILTER (WHERE created_at >= ${today}), 0)::bigint AS gems_today,
               COALESCE(SUM(coin_amount) FILTER (WHERE created_at >= ${month}), 0)::bigint AS coins_month,
               COALESCE(SUM(${gemsExpr}) FILTER (WHERE created_at >= ${month}), 0)::bigint AS gems_month
        FROM coin_transactions
        WHERE user_id = ${userId} AND type IN (${Prisma.join(types)}) AND status = 'success'
        GROUP BY type`,
      this.prisma.$queryRaw<
        Array<{
          n: number;
          coins: bigint;
          xp: bigint;
          frames: number;
          coins_today: bigint;
          xp_today: bigint;
          frames_today: number;
          coins_month: bigint;
          xp_month: bigint;
          frames_month: number;
        }>
      >`
        SELECT COUNT(*)::int AS n,
               COALESCE(SUM(rr.coins), 0)::bigint AS coins,
               COALESCE(SUM(rr.xp), 0)::bigint AS xp,
               COUNT(rr.frame_id)::int AS frames,
               COALESCE(SUM(rr.coins) FILTER (WHERE rl.created_at >= ${today}), 0)::bigint AS coins_today,
               COALESCE(SUM(rr.xp) FILTER (WHERE rl.created_at >= ${today}), 0)::bigint AS xp_today,
               COUNT(rr.frame_id) FILTER (WHERE rl.created_at >= ${today})::int AS frames_today,
               COALESCE(SUM(rr.coins) FILTER (WHERE rl.created_at >= ${month}), 0)::bigint AS coins_month,
               COALESCE(SUM(rr.xp) FILTER (WHERE rl.created_at >= ${month}), 0)::bigint AS xp_month,
               COUNT(rr.frame_id) FILTER (WHERE rl.created_at >= ${month})::int AS frames_month
        FROM rocket_rewards rr
        JOIN rocket_launches rl ON rl.id = rr.launch_id
        WHERE rr.user_id = ${userId}`,
      // Recharge gifts + levels (items) and cash card commission, one row per source.
      this.prisma.$queryRaw<
        Array<{
          cat: 'recharge' | 'cash';
          n: number;
          frames: number;
          bars: number;
          cash: bigint;
          frames_today: number;
          bars_today: number;
          cash_today: bigint;
          frames_month: number;
          bars_month: number;
          cash_month: bigint;
        }>
      >`
        WITH x AS (
          SELECT 'recharge' AS cat, created_at, frame_id, entry_bar_id, 0::bigint AS paise
            FROM recharge_reward_lots WHERE user_id = ${userId} AND status = 'granted'
          UNION ALL
          SELECT 'recharge', created_at, frame_id, entry_bar_id, 0::bigint
            FROM recharge_level_grants WHERE user_id = ${userId}
          UNION ALL
          SELECT 'cash', created_at, NULL::bigint, NULL::bigint, amount_paise
            FROM cash_card_ledger WHERE user_id = ${userId} AND kind = 'EARN' AND amount_paise > 0
        )
        SELECT cat, COUNT(*)::int AS n,
               COUNT(frame_id)::int AS frames, COUNT(entry_bar_id)::int AS bars,
               COALESCE(SUM(paise), 0)::bigint AS cash,
               COUNT(frame_id) FILTER (WHERE created_at >= ${today})::int AS frames_today,
               COUNT(entry_bar_id) FILTER (WHERE created_at >= ${today})::int AS bars_today,
               COALESCE(SUM(paise) FILTER (WHERE created_at >= ${today}), 0)::bigint AS cash_today,
               COUNT(frame_id) FILTER (WHERE created_at >= ${month})::int AS frames_month,
               COUNT(entry_bar_id) FILTER (WHERE created_at >= ${month})::int AS bars_month,
               COALESCE(SUM(paise) FILTER (WHERE created_at >= ${month}), 0)::bigint AS cash_month
        FROM x GROUP BY cat`,
    ]);

    const periods = {
      today: emptyTotals(),
      month: emptyTotals(),
      all: emptyTotals(),
    };
    const categories = Object.fromEntries(
      REWARD_CATEGORIES.map((c) => [c, { count: 0, ...emptyTotals() }]),
    ) as Record<RewardCategory, { count: number } & Totals>;

    for (const row of ledger) {
      const cat = LEDGER_REWARD_TYPES[row.type]?.category;
      if (!cat) continue;
      categories[cat].count += row.n;
      categories[cat].coins += Number(row.coins);
      categories[cat].gems += Number(row.gems);
      periods.all.coins += Number(row.coins);
      periods.all.gems += Number(row.gems);
      periods.today.coins += Number(row.coins_today);
      periods.today.gems += Number(row.gems_today);
      periods.month.coins += Number(row.coins_month);
      periods.month.gems += Number(row.gems_month);
    }
    const rk = rocket[0];
    if (rk) {
      Object.assign(categories.rocket, {
        count: rk.n,
        coins: Number(rk.coins),
        xp: Number(rk.xp),
        frames: rk.frames,
      });
      const add = (t: Totals, coins: bigint, xp: bigint, frames: number) => {
        t.coins += Number(coins);
        t.xp += Number(xp);
        t.frames += frames;
      };
      add(periods.all, rk.coins, rk.xp, rk.frames);
      add(periods.today, rk.coins_today, rk.xp_today, rk.frames_today);
      add(periods.month, rk.coins_month, rk.xp_month, rk.frames_month);
    }
    for (const e of extras) {
      Object.assign(categories[e.cat], {
        count: e.n,
        frames: e.frames,
        entry_bars: e.bars,
        cash_paise: Number(e.cash),
      });
      const add = (t: Totals, f: number, b: number, c: bigint) => {
        t.frames += f;
        t.entry_bars += b;
        t.cash_paise += Number(c);
      };
      add(periods.all, e.frames, e.bars, e.cash);
      add(periods.today, e.frames_today, e.bars_today, e.cash_today);
      add(periods.month, e.frames_month, e.bars_month, e.cash_month);
    }
    return { ...periods, categories };
  }
}
