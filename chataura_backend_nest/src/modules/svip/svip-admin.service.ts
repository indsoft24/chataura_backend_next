import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import {
  SVIP_SETTING_KEYS,
  readSvipSettings,
  svipSettingsForApi,
} from './svip.config';
import { validateLevelTable } from './svip.rules';
import { SvipService } from './svip.service';
import { clearAdminSettingsCache } from '../../common/cache/admin-settings-cache';

type LevelInput = {
  level?: unknown;
  name?: unknown;
  purchase_price?: unknown;
  recharge_coins?: unknown;
  renew_coins?: unknown;
  seller_price?: unknown;
  monthly_reward?: unknown;
  is_active?: unknown;
  dice_refreshes?: unknown;
  gold_mine_bonus_draws?: unknown;
};

/** Small non-negative int (perk counts); -1 = invalid. */
function toCount(raw: unknown, fallback: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(str(raw));
  return Number.isInteger(n) && n >= 0 && n <= 20 ? n : -1;
}

function str(raw: unknown): string {
  return typeof raw === 'string' ||
    typeof raw === 'number' ||
    typeof raw === 'bigint'
    ? String(raw).trim()
    : '';
}

/** Whole coins, 0 or more; -1 = invalid. */
function toCoins(raw: unknown, fallback: bigint): bigint {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const s = str(raw);
  return /^\d{1,12}$/.test(s) ? BigInt(s) : -1n;
}

function toBig(raw: unknown): bigint {
  const s = str(raw);
  return /^-?\d{1,19}$/.test(s) ? BigInt(s) : -1n;
}

/** Super admin panel side of SVIP: level ladder + global settings. */
@Injectable()
export class SvipAdminService {
  private readonly logger = new Logger(SvipAdminService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly svip: SvipService,
  ) {}

  async getConfig() {
    this.svip.invalidateConfig();
    const { settings, levels } = await this.svip.config();
    const counts = await this.prisma.userSvip.groupBy({
      by: ['level'],
      where: { status: { in: ['active', 'grace'] } },
      _count: { _all: true },
    });
    const members = new Map(counts.map((c) => [c.level, c._count._all]));
    return {
      settings: svipSettingsForApi(settings),
      levels: levels.map((l) => ({
        level: l.level,
        name: l.name,
        purchase_price: Number(l.purchasePrice),
        recharge_coins: Number(l.rechargeCoins),
        renew_coins: Number(l.renewCoins),
        seller_price: Number(l.sellerPrice),
        monthly_reward: Number(l.monthlyReward),
        is_active: l.isActive,
        dice_refreshes: l.diceRefreshes,
        gold_mine_bonus_draws: l.goldMineBonusDraws,
        members: members.get(l.level) ?? 0,
      })),
    };
  }

  /** Replace the ladder and/or settings. Levels not sent are left as they are. */
  async updateConfig(
    body: { settings?: Record<string, unknown>; levels?: LevelInput[] },
    actorId: bigint,
  ) {
    if (body?.levels !== undefined) {
      if (!Array.isArray(body.levels)) this.invalid('levels must be an array');
      const existing = await this.prisma.svipLevelConfig.findMany();
      const old = new Map(existing.map((l) => [l.level, l]));
      const incoming = body.levels.map((r) => {
        const level = Number(r.level);
        return {
          level,
          name: str(r.name).slice(0, 64),
          purchasePrice: toBig(r.purchase_price),
          rechargeCoins: toCoins(r.recharge_coins, old.get(level)?.rechargeCoins ?? 0n),
          renewCoins: toCoins(r.renew_coins, old.get(level)?.renewCoins ?? 0n),
          monthlyReward: toBig(r.monthly_reward),
          sellerPrice:
            r.seller_price === undefined || r.seller_price === ''
              ? (old.get(level)?.sellerPrice ?? 0n)
              : toBig(r.seller_price),
          isActive: r.is_active === true || r.is_active === 'true',
          diceRefreshes: toCount(
            r.dice_refreshes,
            old.get(level)?.diceRefreshes ?? 2,
          ),
          goldMineBonusDraws: toCount(
            r.gold_mine_bonus_draws,
            old.get(level)?.goldMineBonusDraws ?? 2,
          ),
        };
      });
      const badCoins = incoming.find((r) => r.rechargeCoins < 0n || r.renewCoins < 0n);
      if (badCoins)
        this.invalid(`level ${badCoins.level}: recharge and renew coins must be whole numbers, 0 or more`);
      const badSeller = incoming.find((r) => r.sellerPrice < 0n);
      if (badSeller)
        this.invalid(`level ${badSeller.level}: seller price must be 0 or more coins`);
      const badCount = incoming.find(
        (r) => r.diceRefreshes < 0 || r.goldMineBonusDraws < 0,
      );
      if (badCount)
        this.invalid(
          `level ${badCount.level}: re-rolls and bonus draws must be 0–20`,
        );
      const merged = new Map(
        existing.map((l) => [
          l.level,
          l as (typeof incoming)[number],
        ]),
      );
      for (const r of incoming) merged.set(r.level, r);
      const err = validateLevelTable([...merged.values()].map((r) => ({ ...r, rechargeCoins: Number(r.rechargeCoins) })));
      if (err) this.invalid(err);
      await this.prisma.$transaction(
        incoming.map((r) =>
          this.prisma.svipLevelConfig.upsert({
            where: { level: r.level },
            create: r,
            update: {
              name: r.name,
              purchasePrice: r.purchasePrice,
              rechargeCoins: r.rechargeCoins,
              renewCoins: r.renewCoins,
              sellerPrice: r.sellerPrice,
              monthlyReward: r.monthlyReward,
              isActive: r.isActive,
              diceRefreshes: r.diceRefreshes,
              goldMineBonusDraws: r.goldMineBonusDraws,
            },
          }),
        ),
      );
    }

    if (body?.settings !== undefined) {
      const current = await this.prisma.adminSetting.findUnique({
        where: { id: 1 },
      });
      const extra = {
        ...((current?.extraSettings as Record<string, unknown>) ?? {}),
      };
      for (const key of Object.values(SVIP_SETTING_KEYS)) {
        if (body.settings[key] !== undefined) extra[key] = body.settings[key];
      }
      // Store the clamped values, so what's saved is exactly what the engine uses.
      Object.assign(extra, svipSettingsForApi(readSvipSettings(extra)));
      await this.prisma.adminSetting.upsert({
        where: { id: 1 },
        create: { id: 1, extraSettings: extra as Prisma.InputJsonValue },
        update: { extraSettings: extra as Prisma.InputJsonValue },
      });
      clearAdminSettingsCache();
    }

    this.svip.invalidateConfig();
    const result = await this.getConfig();
    this.logger.log(
      `SVIP config updated by admin ${actorId}: ${JSON.stringify(result.settings)}`,
    );
    return result;
  }

  /** Coin sellers with their balance and this month's SVIP giving. Balances change only via admin adjust-balance / ledger. */
  async sellers(q: { page?: string; limit?: string; q?: string }) {
    const page = Math.max(1, Number(q.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(q.limit) || 25));
    const term = String(q.q ?? '').trim();
    const where: Prisma.UserWhereInput = {
      role: 'seller',
      deletedAt: null,
      ...(term ? { OR: [{ displayId: term }, { name: { contains: term, mode: 'insensitive' } }, { displayName: { contains: term, mode: 'insensitive' } }] } : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.user.count({ where }),
      this.prisma.user.findMany({
        where,
        orderBy: { id: 'asc' },
        skip: (page - 1) * limit,
        take: limit,
        select: { id: true, displayId: true, name: true, displayName: true, avatarUrl: true, walletBalance: true, isSuspended: true, accountStatus: true },
      }),
    ]);
    const now = new Date(Date.now() + 330 * 60_000);
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - 330 * 60_000);
    const sums = await this.prisma.svipGift.groupBy({
      by: ['giverId'],
      where: { giverRole: 'seller', giverId: { in: rows.map((r) => r.id) }, createdAt: { gte: monthStart } },
      _count: { _all: true },
      _sum: { priceCoins: true, rechargeCoins: true },
    });
    const byId = new Map(sums.map((x) => [x.giverId.toString(), x]));
    return {
      total,
      items: rows.map((r) => {
        const t = byId.get(r.id.toString());
        return {
          user_id: r.id.toString(),
          display_id: r.displayId,
          name: r.displayName ?? r.name,
          avatar_url: r.avatarUrl,
          balance: Number(r.walletBalance),
          suspended: r.isSuspended || r.accountStatus !== 'active',
          month_gifts: t?._count._all ?? 0,
          month_spent: Number((t?._sum.priceCoins ?? 0n) + (t?._sum.rechargeCoins ?? 0n)),
        };
      }),
    };
  }

  /** Every SVIP given by a seller or an admin, newest first. */
  async gifts(q: { page?: string; limit?: string; giver?: string }) {
    const page = Math.max(1, Number(q.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(q.limit) || 25));
    const giver = /^\d{1,18}$/.test(String(q.giver ?? '')) ? BigInt(String(q.giver)) : undefined;
    const where: Prisma.SvipGiftWhereInput = giver ? { giverId: giver } : {};
    const [total, rows] = await Promise.all([
      this.prisma.svipGift.count({ where }),
      this.prisma.svipGift.findMany({ where, orderBy: { id: 'desc' }, skip: (page - 1) * limit, take: limit }),
    ]);
    const ids = [...new Set(rows.flatMap((r) => [r.giverId, r.userId]))];
    const users = await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, displayId: true, name: true, displayName: true } });
    const byId = new Map(users.map((u) => [u.id.toString(), u]));
    const who = (id: bigint) => {
      const u = byId.get(id.toString());
      return { user_id: id.toString(), display_id: u?.displayId ?? null, name: u?.displayName ?? u?.name ?? null };
    };
    return {
      total,
      items: rows.map((r) => ({
        id: r.id.toString(),
        giver: who(r.giverId),
        giver_role: r.giverRole,
        user: who(r.userId),
        level: r.level,
        days: r.days,
        kind: r.kind,
        price: Number(r.priceCoins),
        recharge_coins: Number(r.rechargeCoins),
        created_at: r.createdAt.toISOString(),
      })),
    };
  }

  private invalid(message: string): never {
    throw new BadRequestException({
      success: false,
      error: { code: 'VALIDATION_ERROR', message },
    });
  }
}
