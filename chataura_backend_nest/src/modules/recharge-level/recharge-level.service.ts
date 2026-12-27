import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { clearAdminSettingsCache } from '../../common/cache/admin-settings-cache';
import { FcmService } from '../../common/fcm/fcm.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { catalogClientFields } from '../../common/utils/catalog-media';
import { ENTRY_BAR_FOREVER } from '../gamification/entry-bar.rules';
import { LedgerService, REWARD_ONLY_FRAME_CATEGORIES } from '../wallet/ledger.service';
import {
  MAX_RECHARGE_LEVEL,
  RECHARGE_LEVEL_KEYS,
  RechargeLevelSettings,
  levelsError,
  levelsReached,
  parseLevels,
  rechargeLevelSettings,
} from './recharge-level.rules';

type Tx = Prisma.TransactionClient;

/** Private frames (made for one purpose, not in the shop) are allowed; frames from their own system are not. */
const NOT_GIVABLE_FRAMES = new Set(
  [...REWARD_ONLY_FRAME_CATEGORIES, 'relationship'].filter((c) => c !== 'private'),
);
const DAY_MS = 86_400_000;

@Injectable()
export class RechargeLevelService {
  private readonly logger = new Logger(RechargeLevelService.name);
  private running = false;
  /** Recharges changed since this are looked at by the minute check. */
  private cursor: Date | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly fcm: FcmService,
    private readonly ledger: LedgerService,
  ) {}

  private async settings() {
    const row = await this.prisma.adminSetting.findUnique({ where: { id: 1 }, select: { extraSettings: true } });
    return rechargeLevelSettings(row?.extraSettings);
  }

  /** Rupees recharged since `start`: Razorpay INR payments (refunded ones drop out) + coins a seller sent. */
  async totalInr(userId: bigint, s: RechargeLevelSettings, db: Tx | PrismaService = this.prisma) {
    const start = s.startAt!;
    // shortcut: non-INR Razorpay payments don't count (same as cash card); convert if they start selling abroad.
    const [r] = await db.$queryRaw<{ minor: bigint; coins: bigint }[]>`
      SELECT
        (SELECT COALESCE(SUM(amount_minor), 0)::bigint FROM coin_purchase_transactions
          WHERE user_id = ${userId} AND status = 'success' AND payment_source = 'RAZORPAY'
            AND UPPER(currency) = 'INR' AND created_at >= ${start}
            AND COALESCE(gateway_status, '') <> 'refunded') AS minor,
        (SELECT COALESCE(SUM(coin_amount), 0)::bigint FROM coin_transactions
          WHERE user_id = ${userId} AND type = 'SELLER_TRANSFER' AND status = 'success' AND coin_amount > 0
            AND created_at >= ${start}
            AND meta->>'sender_id' IS NOT NULL AND COALESCE(meta->>'source', '') <> 'svip') AS coins`;
    return Number(r.minor) / 100 + Number(r.coins) / s.sellerCoinsPerInr;
  }

  /** Every minute: users whose recharges changed get any level they now reach. */
  @Cron('* * * * *')
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const s = await this.settings();
      if (!s.enabled || !s.startAt || s.levels.length === 0) return;
      const now = Date.now();
      const since = new Date(Math.max(s.startAt.getTime(), this.cursor?.getTime() ?? now - DAY_MS));
      const next = new Date(now - 2 * 60_000); // overlap: a row committed late is still seen
      // A Razorpay payment can turn 'success' some time after it was created; a day covers that.
      const createdSince = new Date(Math.max(s.startAt.getTime(), since.getTime() - DAY_MS));
      const users = await this.prisma.$queryRaw<{ user_id: bigint }[]>`
        SELECT user_id FROM coin_purchase_transactions
         WHERE status = 'success' AND payment_source = 'RAZORPAY'
           AND created_at >= ${createdSince} AND updated_at >= ${since}
        UNION
        SELECT user_id FROM coin_transactions
         WHERE type = 'SELLER_TRANSFER' AND status = 'success' AND coin_amount > 0 AND created_at >= ${since}`;
      for (const { user_id } of users)
        await this.sync(user_id, s).catch((e) => this.logger.warn(`recharge level(${user_id}) failed: ${String(e)}`));
      this.cursor = next;
    } catch (e) {
      this.logger.warn(`recharge level sweep failed: ${String(e)}`);
    } finally {
      this.running = false;
    }
  }

  /**
   * Give every level the user's total has reached and they don't have yet. Levels never go down:
   * a later refund lowers the total, so the next level just takes longer.
   */
  async sync(userId: bigint, s: RechargeLevelSettings) {
    if (!s.enabled || !s.startAt || s.levels.length === 0) return;
    const total = await this.totalInr(userId, s);
    const reached = levelsReached(s.levels, total);
    if (reached.length === 0) return;
    const had = await this.prisma.rechargeLevelGrant.findMany({ where: { userId }, select: { level: true } });
    const have = new Set(had.map((h) => h.level));
    const todo = reached.filter((l) => !have.has(l.level));
    if (todo.length === 0) return;
    const given: Array<{ level: number; items: string[] }> = [];
    try {
      await this.prisma.$transaction(async (tx) => {
        for (const l of todo) {
          // Unique (user, level): a second sync running at the same time fails here and gives nothing.
          await tx.rechargeLevelGrant.create({
            data: {
              userId,
              level: l.level,
              totalInr: new Prisma.Decimal(total.toFixed(2)),
              frameId: l.frameId,
              entryBarId: l.entryBarId,
            },
          });
          const items: string[] = [];
          if (l.coins > 0) {
            await this.ledger.creditCoins(tx, userId, l.coins, 'RECHARGE_LEVEL_REWARD', `Recharge level ${l.level} reward`, `recharge_level_${l.level}`, null, {
              source: 'recharge_level',
              level: l.level,
            });
            items.push(`${l.coins.toLocaleString('en-US')} coins`);
          }
          if (l.frameId) {
            const name = await this.giveFrame(tx, userId, l.frameId);
            if (name) items.push(`frame "${name}"`);
          }
          if (l.entryBarId) {
            const name = await this.giveEntryBar(tx, userId, l.entryBarId);
            if (name) items.push(`entry video "${name}"`);
          }
          given.push({ level: l.level, items });
        }
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return;
      throw e;
    }
    for (const g of given)
      await this.fcm.sendUserNotification({
        userId,
        title: `Recharge Level ${g.level} reached!`,
        body: g.items.length ? `You got ${g.items.join(' and ')}.` : `You are now Recharge Level ${g.level}.`,
        data: { type: 'recharge_level' },
      });
  }

  /** Permanent frame. Returns its name, or null when the frame is gone / switched off. */
  private async giveFrame(tx: Tx, userId: bigint, frameId: bigint) {
    const f = await tx.frame.findFirst({ where: { id: frameId, isActive: true } });
    if (!f) return null;
    // A private frame is worn only through a 'private' unlock (see frame-eligibility).
    const unlockType = (f.category ?? '').toLowerCase() === 'private' ? 'private' : 'recharge_level';
    await tx.userUnlockedFrame.upsert({
      where: { userId_frameId: { userId, frameId } },
      create: { userId, frameId, coinsPaid: 0, unlockType },
      update: { expiresAt: null, durationDays: null, unlockType },
    });
    return f.name;
  }

  /** Permanent entry bar (owned until ENTRY_BAR_FOREVER). */
  private async giveEntryBar(tx: Tx, userId: bigint, entryBarId: bigint) {
    const b = await tx.entryBar.findFirst({ where: { id: entryBarId, isActive: true, svipLevel: 0 } });
    if (!b) return null;
    await tx.userEntryBar.upsert({
      where: { userId_entryBarId: { userId, entryBarId } },
      create: { userId, entryBarId, expiresAt: ENTRY_BAR_FOREVER, coinsPaid: 0n },
      update: { expiresAt: ENTRY_BAR_FOREVER },
    });
    // Already wearing it as a bought bar: the room reads its end from the user row.
    await tx.user.updateMany({
      where: { id: userId, selectedEntryBarId: entryBarId, selectedEntryBarPaidUntil: { not: null } },
      data: { selectedEntryBarPaidUntil: ENTRY_BAR_FOREVER },
    });
    return b.name;
  }

  /** For the recharge screen: level, total, what each level gives. Opening it also gives what is due. */
  async mine(userId: bigint) {
    const s = await this.settings();
    if (!s.enabled || !s.startAt || s.levels.length === 0) return { enabled: false };
    await this.sync(userId, s).catch((e) => this.logger.warn(`recharge level(${userId}) failed: ${String(e)}`));
    const [total, grants, frames, bars] = await Promise.all([
      this.totalInr(userId, s),
      this.prisma.rechargeLevelGrant.findMany({ where: { userId }, select: { level: true } }),
      this.prisma.frame.findMany({ where: { id: { in: s.levels.flatMap((l) => (l.frameId ? [l.frameId] : [])) }, isActive: true } }),
      this.prisma.entryBar.findMany({
        where: { id: { in: s.levels.flatMap((l) => (l.entryBarId ? [l.entryBarId] : [])) }, isActive: true, svipLevel: 0 },
      }),
    ]);
    const have = new Set(grants.map((g) => g.level));
    const level = Math.max(0, ...grants.map((g) => g.level));
    const frameById = new Map(frames.map((f) => [f.id, f]));
    const barById = new Map(bars.map((b) => [b.id, b]));
    const next = s.levels.find((l) => l.level > level) ?? null;
    return {
      enabled: true,
      level,
      total_inr: Math.floor(total * 100) / 100,
      next: next ? { level: next.level, min_inr: next.minInr, need_inr: Math.max(0, Math.ceil(next.minInr - total)) } : null,
      levels: s.levels.map((l) => {
        const f = l.frameId ? frameById.get(l.frameId) : undefined;
        const b = l.entryBarId ? barById.get(l.entryBarId) : undefined;
        return {
          level: l.level,
          min_inr: l.minInr,
          reached: have.has(l.level),
          coins: l.coins,
          frame: f ? { id: Number(f.id), name: f.name, ...catalogClientFields(f.imageUrl, f.animationUrl) } : null,
          entry_bar: b ? { id: Number(b.id), name: b.name, ...catalogClientFields(b.imageUrl, b.animationUrl) } : null,
        };
      }),
    };
  }

  // ---- admin panel ----

  async adminGet() {
    const s = await this.settings();
    const counts = await this.prisma.rechargeLevelGrant.groupBy({ by: ['level'], _count: { _all: true } });
    const byLevel = new Map(s.levels.map((l) => [l.level, l]));
    return {
      enabled: s.enabled,
      start_at: s.startAt?.toISOString() ?? null,
      seller_coins_per_inr: s.sellerCoinsPerInr,
      levels: Array.from({ length: MAX_RECHARGE_LEVEL }, (_, i) => {
        const l = byLevel.get(i + 1);
        return {
          level: i + 1,
          min_inr: l?.minInr ?? null,
          frame_id: l?.frameId ? Number(l.frameId) : null,
          entry_bar_id: l?.entryBarId ? Number(l.entryBarId) : null,
          coins: l?.coins ?? 0,
          users: counts.find((c) => c.level === i + 1)?._count._all ?? 0,
        };
      }),
    };
  }

  async adminUpdate(
    body: { enabled?: unknown; seller_coins_per_inr?: unknown; levels?: unknown },
    actorId: bigint,
  ) {
    const bad = (m: string): never => {
      throw new BadRequestException({ success: false, error: { code: 'INVALID', message: m } });
    };
    const rawLevels = Array.isArray(body?.levels) ? (body.levels as Array<Record<string, unknown>>) : [];
    // Rows with an amount are levels; an amount that is there but not a positive number is an error.
    for (const r of rawLevels) {
      const v = r?.min_inr;
      if (v === null || v === undefined || v === '') continue;
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0 || n > 100_000_000) bad(`Level ${r?.level}: amount must be 1–100000000`);
      const c = Number(r?.coins ?? 0);
      if (!Number.isInteger(c) || c < 0 || c > 1_000_000_000_000) bad(`Level ${r?.level}: coins must be a whole number, 0 or more`);
    }
    const levels = parseLevels(rawLevels);
    const err = levelsError(levels);
    if (err) bad(err);
    const frameIds = levels.flatMap((l) => (l.frameId ? [l.frameId] : []));
    const barIds = levels.flatMap((l) => (l.entryBarId ? [l.entryBarId] : []));
    const [frames, bars] = await Promise.all([
      this.prisma.frame.findMany({ where: { id: { in: frameIds } } }),
      this.prisma.entryBar.findMany({ where: { id: { in: barIds } } }),
    ]);
    for (const l of levels) {
      const f = l.frameId ? frames.find((x) => x.id === l.frameId) : null;
      if (l.frameId && !f?.isActive) bad(`Level ${l.level}: that frame does not exist or is off`);
      if (f && NOT_GIVABLE_FRAMES.has((f.category ?? '').toLowerCase()))
        bad(`Level ${l.level}: reward, role, CP and SVIP frames cannot be given here`);
      const b = l.entryBarId ? bars.find((x) => x.id === l.entryBarId) : null;
      if (l.entryBarId && !b?.isActive) bad(`Level ${l.level}: that entry bar does not exist or is off`);
      if (b && b.svipLevel > 0) bad(`Level ${l.level}: SVIP entry bars cannot be given here`);
    }
    const enabled = body?.enabled === true || body?.enabled === 'true';
    if (enabled && levels.length === 0) bad('Set at least level 1 before turning this on');
    const coins = Number(body?.seller_coins_per_inr);
    if (!Number.isInteger(coins) || coins < 1 || coins > 100_000_000) bad('Coins per Rs 1 must be 1–100000000');
    const k = RECHARGE_LEVEL_KEYS;
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.adminSetting.findUnique({ where: { id: 1 } });
      const extra = (row?.extraSettings as Record<string, unknown> | null) ?? {};
      const merged = {
        ...extra,
        [k.enabled]: enabled,
        [k.sellerCoinsPerInr]: coins,
        [k.levels]: levels.map((l) => ({
          level: l.level,
          min_inr: l.minInr,
          frame_id: l.frameId ? Number(l.frameId) : null,
          entry_bar_id: l.entryBarId ? Number(l.entryBarId) : null,
          coins: l.coins,
        })),
        // Counting starts the first time it goes on and never restarts (switching off and on keeps everyone's total).
        ...(enabled && !rechargeLevelSettings(extra).startAt ? { [k.startAt]: new Date().toISOString() } : {}),
      };
      await tx.adminSetting.upsert({ where: { id: 1 }, create: { id: 1, extraSettings: merged }, update: { extraSettings: merged } });
    });
    clearAdminSettingsCache();
    this.logger.log(`Recharge levels updated by admin ${actorId}`);
    return this.adminGet();
  }
}
