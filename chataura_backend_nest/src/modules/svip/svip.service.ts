import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { FcmService } from '../../common/fcm/fcm.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { LedgerService } from '../wallet/ledger.service';
import { grantMedal } from '../medal/medal.rules';
import { ENTRY_BAR_ORDER, entryBarMedia } from '../gamification/entry-bar.rules';
import { svipArtOf } from './svip-art';
import { svipStyleLevel } from './svip-chrome';
import {
  SvipSettings,
  readSvipSettings,
  svipSettingsForApi,
} from './svip.config';
import {
  Membership,
  addDays,
  effectiveLevel,
  RechargeLot,
  creditExpiresAt,
  creditOf,
  graceEndsAt,
  graceFor,
  stepDownLevel,
  inRenewWindow,
  maintenanceFee,
  planGift,
  planUnlock,
  renewsByRechargeOnly,
  svipMonth,
  svipDay,
  dailyReward,
  svipStatus,
  takeCredit,
} from './svip.rules';

type Tx = Prisma.TransactionClient;

export type SvipLevel = {
  level: number;
  name: string;
  purchasePrice: bigint;
  /** Coins received (recharge or from a seller) that unlock this level (0 = cannot be unlocked). */
  rechargeCoins: number;
  /** Coins received to renew this level. */
  renewCoins: number;
  /** Coins a coin seller pays to give this level (0 = not for sellers). */
  sellerPrice: bigint;
  monthlyReward: bigint;
  isActive: boolean;
  diceRefreshes: number;
  goldMineBonusDraws: number;
  /** GCS art URLs (see svip-art.ts); raw JSON, sanitised by svipArtOf on the way out. */
  art?: unknown;
};

/** Game perks the user's live SVIP level gives (all zero without SVIP). */
export type SvipPerks = {
  level: number;
  diceRefreshes: number;
  goldMineBonusDraws: number;
};

/** Ledger types written by SVIP. All coin rows carry a unique reference id. */
export const SVIP_LEDGER_TYPES = [
  'SVIP_PURCHASE',
  'SVIP_UPGRADE',
  'SVIP_MAINTENANCE',
  'SVIP_MONTHLY_REWARD',
  'SVIP_ADMIN',
] as const;

const CONFIG_TTL_MS = 30_000;
const ALL_ITEMS_ON = { bubbleOn: true, roomCardOn: true, micWaveOn: true };
const PROMO_BATCH = 300;
const RENEW_BATCH = 200;

/** Each level's frame is the frames row with this slug. */
export function svipFrameSlug(level: number) {
  return `svip${level}_frame`;
}

/** Frame slugs of SVIP 1..level: a member may wear any of them. */
export function svipFrameSlugsUpTo(level: number) {
  return Array.from({ length: Math.max(0, level) }, (_, i) => svipFrameSlug(i + 1));
}

/** SVIP level of an SVIP frame slug, or 0. */
export function svipLevelOfFrameSlug(slug: string | null | undefined) {
  const m = /^svip(\d+)_frame$/.exec(slug ?? '');
  return m ? Number(m[1]) : 0;
}

export function svipError(code: string, message: string): never {
  throw new BadRequestException({ success: false, error: { code, message } });
}

@Injectable()
export class SvipService {
  private readonly logger = new Logger(SvipService.name);
  private cache: {
    at: number;
    settings: SvipSettings;
    levels: SvipLevel[];
  } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly fcm: FcmService,
  ) {}

  async config(): Promise<{ settings: SvipSettings; levels: SvipLevel[] }> {
    if (this.cache && Date.now() - this.cache.at < CONFIG_TTL_MS)
      return this.cache;
    const [row, levels] = await Promise.all([
      this.prisma.adminSetting.findUnique({
        where: { id: 1 },
        select: { extraSettings: true },
      }),
      this.prisma.svipLevelConfig.findMany({ orderBy: { level: 'asc' } }),
    ]);
    this.cache = {
      at: Date.now(),
      settings: readSvipSettings(
        row?.extraSettings as Record<string, unknown> | null,
      ),
      levels: levels.map((l) => ({ ...l, rechargeCoins: Number(l.rechargeCoins), renewCoins: Number(l.renewCoins) })),
    };
    return this.cache;
  }

  invalidateConfig() {
    this.cache = null;
  }

  /** The SVIP level whose perks apply to this user now (0 = none). */
  async levelOf(userId: bigint): Promise<number> {
    const [{ settings }, m] = await Promise.all([
      this.config(),
      this.prisma.userSvip.findUnique({ where: { userId } }),
    ]);
    return effectiveLevel(m, new Date(), settings.graceDays);
  }

  async perksOf(userId: bigint): Promise<SvipPerks> {
    const [{ levels, settings }, m] = await Promise.all([
      this.config(),
      this.prisma.userSvip.findUnique({ where: { userId } }),
    ]);
    const now = new Date();
    // Grace keeps the look (title, entrance, bubble, frame) but none of the extra perks.
    const level = svipStatus(m, now, settings.graceDays) === 'active' ? effectiveLevel(m, now, settings.graceDays) : 0;
    const row = levels.find((l) => l.level === level);
    return {
      level,
      diceRefreshes: row ? row.diceRefreshes : 0,
      goldMineBonusDraws: row ? row.goldMineBonusDraws : 0,
    };
  }

  async center(userId: bigint) {
    // Launch promo: opening the Center is enough, no need to wait for the minute sweep.
    await this.grantPromo(userId).catch((e) => this.logger.warn(`promo(${userId}) failed: ${String(e)}`));
    // A recharge that just went through shows up straight away, without waiting for the minute sweep.
    await this.syncFromRecharges(userId).catch((e) =>
      this.logger.warn(`recharge sync(${userId}) failed: ${String(e)}`),
    );
    const now = new Date();
    const month = svipMonth(now);
    const day = svipDay(now);
    const [{ settings, levels }, m, user, points, claim] = await Promise.all([
      this.config(),
      this.prisma.userSvip.findUnique({ where: { userId } }),
      this.prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: { walletBalance: true },
      }),
      this.prisma.svipMonthlyPoints.findUnique({
        where: { userId_month: { userId, month } },
      }),
      this.prisma.coinTransaction.findFirst({
        // Legacy monthly claim of this month counts too, so nobody is paid twice for the same days.
        where: { userId, referenceId: { in: [this.dailyRef(day), this.monthlyRef(month)] } },
        select: { id: true },
      }),
    ]);
    const status = svipStatus(m, now, settings.graceDays);
    const level = effectiveLevel(m, now, settings.graceDays);
    const current = levels.find((l) => l.level === level);
    const fee = current
      ? maintenanceFee(current.purchasePrice, settings.maintenancePct)
      : 0n;
    const lots = await this.rechargeLots(this.prisma, userId, now, settings.rechargeDays);
    const credit = creditOf(lots);
    const curCost = current && current.rechargeCoins > 0 ? current.rechargeCoins : 0;
    const renewCost = current && current.renewCoins > 0 ? current.renewCoins : curCost;
    const renewOpen =
      !!m &&
      level > 0 &&
      (status === 'grace' || inRenewWindow(m.periodEndsAt, now, settings.renewDays));

    return {
      enabled: settings.enabled,
      wallet_balance: Number(user.walletBalance),
      settings: svipSettingsForApi(settings),
      me: {
        level,
        status,
        last_level: m?.level ?? 0,
        // recharge | admin | seller | promo. Non-recharge SVIP renews by recharge only (no coin fee).
        source: m?.source ?? 'recharge',
        renew_recharge_only: renewsByRechargeOnly(m),
        period_ends_at: m && level > 0 ? m.periodEndsAt.toISOString() : null,
        grace_ends_at:
          m && level > 0
            ? graceEndsAt(m.periodEndsAt, graceFor(m, settings.graceDays)).toISOString()
            : null,
        maintenance_fee: renewsByRechargeOnly(m) ? 0 : Number(fee),
        // Renewing with coins (the fee above) or by receiving this level's renew coins.
        can_renew: renewOpen,
        renew_recharge_coins: renewCost,
        renew_opens_at:
          m && level > 0 && status === 'active'
            ? new Date(m.periodEndsAt.getTime() - settings.renewDays * 86_400_000).toISOString()
            : null,
        recharge_credit_coins: credit,
        recharge_credit_expires_at: creditExpiresAt(lots, settings.rechargeDays)?.toISOString() ?? null,
        points_this_month: Number(points?.points ?? 0n),
        monthly_reward: {
          month,
          day,
          // The level's daily coins (admin sets a per-day amount).
          amount: Number(dailyReward(current?.monthlyReward ?? 0n)),
          claimed: !!claim,
          can_claim:
            status === 'active' &&
            !claim &&
            dailyReward(current?.monthlyReward ?? 0n) > 0n,
        },
      },
      levels: levels.map((l) => {
        // What this level still needs: the full amount, or the difference when moving up.
        const unlockable = l.isActive && l.rechargeCoins > 0;
        const kind =
          l.level === level
            ? 'current'
            : !unlockable || l.level < level
              ? 'unavailable'
              : level === 0 || status === 'expired' ? 'unlock' : status === 'grace' ? 'renew_first' : 'upgrade';
        const cost = kind === 'unlock' ? l.rechargeCoins : kind === 'upgrade' ? Math.max(0, l.rechargeCoins - curCost) : 0;
        return {
          level: l.level,
          name: l.name,
          recharge_coins: l.rechargeCoins,
          renew_coins: l.renewCoins > 0 ? l.renewCoins : l.rechargeCoins,
          monthly_reward: Number(l.monthlyReward),
          dice_refreshes: l.diceRefreshes,
          gold_mine_bonus_draws: l.goldMineBonusDraws,
          maintenance_fee: Number(
            maintenanceFee(l.purchasePrice, settings.maintenancePct),
          ),
          for_sale: l.isActive,
          art: svipArtOf(l.art),
          action: kind,
          need_coins: kind === 'unlock' || kind === 'upgrade' ? Math.max(0, cost - credit) : 0,
        };
      }),
    };
  }

  /**
   * Coins received in the last `days` days that may still pay for SVIP, with how much of each is used:
   * Razorpay coin purchases, and coins a coin seller sent. Gifts, game wins and rewards never count.
   */
  private async rechargeLots(db: Tx | PrismaService, userId: bigint, now: Date, days: number): Promise<RechargeLot[]> {
    const since = new Date(now.getTime() - days * 86_400_000);
    const [purchases, transfers] = await Promise.all([
      db.coinPurchaseTransaction.findMany({
        where: { userId, status: 'success', paymentSource: 'RAZORPAY', createdAt: { gte: since } },
        select: { id: true, createdAt: true, coinsCredited: true },
      }),
      db.coinTransaction.findMany({
        where: { userId, type: 'SELLER_TRANSFER', status: 'success', coinAmount: { gt: 0 }, createdAt: { gte: since } },
        select: { id: true, createdAt: true, coinAmount: true, meta: true },
      }),
    ]);
    const lots = [
      ...purchases.map((r) => ({ key: `p:${r.id}`, createdAt: r.createdAt, coins: Number(r.coinsCredited) })),
      // Only coins a seller sent (the receiving row carries sender_id), never the seller's own debit row.
      ...transfers
        .filter((r) => {
          const m = r.meta as { sender_id?: unknown; source?: unknown } | null;
          return m?.sender_id != null && m.source !== 'svip'; // 'svip' = the old give-SVIP path, already paid for
        })
        .map((r) => ({ key: `t:${r.id}`, createdAt: r.createdAt, coins: Number(r.coinAmount) })),
    ];
    if (lots.length === 0) return [];
    const spent = await db.svipCoinSpend.groupBy({
      by: ['lotKey'],
      where: { lotKey: { in: lots.map((l) => l.key) } },
      _sum: { coins: true },
    });
    const used = new Map(spent.map((x) => [x.lotKey, Number(x._sum.coins ?? 0n)]));
    return lots
      .map((l) => ({ ...l, spent: used.get(l.key) ?? 0 }))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  /**
   * Turns unused recharge credit into SVIP: unlocks a level, upgrades, or renews (see `planUnlock`).
   * Idempotent: every rupee used is recorded against its recharge, so nothing is counted twice.
   */
  async syncFromRecharges(userId: bigint): Promise<boolean> {
    const { settings, levels } = await this.config();
    if (!settings.enabled) return false;
    let changed = false;
    const notes: Array<{ title: string; body: string }> = [];
    // Past grace but not yet swept: step down / end first, so credit is never spent on a stale level.
    const cur = await this.prisma.userSvip.findUnique({ where: { userId } });
    if (cur && cur.status !== 'expired' && svipStatus(cur, new Date(), settings.graceDays) === 'expired')
      await this.renewOne(userId, new Date(), false);

    await this.prisma.$transaction(async (tx) => {
      await this.lockMember(tx, userId);
      for (let step = 0; step < 5; step++) {
        const now = new Date();
        const m = await tx.userSvip.findUnique({ where: { userId } });
        const lots = await this.rechargeLots(tx, userId, now, settings.rechargeDays);
        const status = svipStatus(m, now, settings.graceDays);
        const plan = planUnlock(
          status,
          m?.level ?? 0,
          m?.periodEndsAt ?? null,
          now,
          settings.renewDays,
          creditOf(lots),
          levels,
        );
        if (!plan) break;
        const spends = takeCredit(lots, plan.cost);
        if (!spends) break;

        // Late renewals continue from the old end, so grace days are never free extra days.
        const periodEndsAt =
          plan.kind === 'buy'
            ? addDays(now, settings.periodDays)
            : plan.kind === 'renew'
              ? addDays(m!.periodEndsAt, settings.periodDays)
              : m!.periodEndsAt;
        const data = {
          level: plan.level,
          status: 'active',
          periodStartsAt: plan.kind === 'buy' ? now : plan.kind === 'renew' ? m!.periodEndsAt : m!.periodStartsAt,
          periodEndsAt,
          lastChargeAttemptAt: null,
          source: 'recharge',
          // A new membership wears everything; an upgrade or renewal keeps the choices.
          ...(plan.kind === 'buy' ? ALL_ITEMS_ON : {}),
        };
        await tx.userSvip.upsert({ where: { userId }, create: { userId, ...data }, update: data });
        await this.grantItems(tx, userId, plan.level, graceEndsAt(periodEndsAt, settings.graceDays), plan.kind !== 'renew');
        for (const sp of spends)
          await tx.svipCoinSpend.create({
            data: { userId, lotKey: sp.key, coins: BigInt(sp.coins), level: plan.level, kind: plan.kind },
          });
        notes.push({
          title: plan.kind === 'buy' ? `SVIP ${plan.level} unlocked` : plan.kind === 'upgrade' ? `Upgraded to SVIP ${plan.level}` : 'SVIP renewed',
          body:
            plan.kind === 'renew'
              ? `Your SVIP ${plan.level} is renewed for ${settings.periodDays} days.`
              : `Your coins unlocked SVIP ${plan.level} for ${settings.periodDays} days.`,
        });
        changed = true;
      }
    });

    for (const n of notes)
      await this.fcm.sendUserNotification({ userId, ...n, data: { type: 'svip', outcome: 'recharge' } });
    return changed;
  }

  /** Pay the maintenance fee now (member in grace who topped up). */
  async renew(userId: bigint) {
    const outcome = await this.renewOne(userId, new Date(), true);
    if (outcome === 'not_due')
      svipError('NOT_DUE', 'Your SVIP does not need renewing yet');
    if (outcome === 'recharge_only')
      svipError('RECHARGE_REQUIRED', 'Recharge to renew your SVIP');
    if (outcome === 'expired' || outcome === 'none')
      svipError(
        'SVIP_EXPIRED',
        'Your SVIP has ended. Recharge to unlock it again',
      );
    if (outcome === 'insufficient')
      svipError('INSUFFICIENT_BALANCE', 'Insufficient coin balance');
    return this.center(userId);
  }

  async claimMonthly(userId: bigint) {
    const { settings, levels } = await this.config();
    const now = new Date();
    const month = svipMonth(now);
    const day = svipDay(now);
    let amount = 0n;
    await this.prisma.$transaction(async (tx) => {
      await this.lockMember(tx, userId);
      const m = await tx.userSvip.findUnique({ where: { userId } });
      if (svipStatus(m, now, settings.graceDays) !== 'active') {
        svipError(
          'NOT_ACTIVE',
          'Only active SVIP members can claim daily coins',
        );
      }
      const ref = this.dailyRef(day);
      const prior = await tx.coinTransaction.findFirst({
        where: { userId, referenceId: { in: [ref, this.monthlyRef(month)] } },
      });
      if (prior) svipError('ALREADY_CLAIMED', 'You already claimed today');
      amount = dailyReward(levels.find((l) => l.level === m!.level)?.monthlyReward ?? 0n);
      if (amount <= 0n)
        svipError('NO_REWARD', 'No daily coins for this level');
      await this.ledger.creditCoins(
        tx,
        userId,
        amount,
        'SVIP_MONTHLY_REWARD',
        `SVIP ${m!.level} daily coins`,
        ref,
        undefined,
        { source: 'svip', currency: 'coins', level: m!.level, month, day },
      );
    });
    return { ...(await this.center(userId)), claimed_amount: Number(amount) };
  }

  async records(userId: bigint, cursor?: string) {
    const take = 30;
    const before =
      cursor && /^\d{1,18}$/.test(cursor) ? BigInt(cursor) : undefined;
    const rows = await this.prisma.coinTransaction.findMany({
      where: {
        userId,
        type: { in: [...SVIP_LEDGER_TYPES] },
        ...(before ? { id: { lt: before } } : {}),
      },
      orderBy: { id: 'desc' },
      take: take + 1,
    });
    const page = rows.slice(0, take);
    return {
      items: page.map((r) => ({
        id: r.id.toString(),
        type: r.type,
        title: r.title,
        coins: Number(r.coinAmount),
        created_at: r.createdAt.toISOString(),
      })),
      next_cursor:
        rows.length > take ? page[page.length - 1].id.toString() : null,
    };
  }

  /** Ends memberships that are past grace. Nothing is charged automatically any more. */
  @Cron('5 * * * *')
  async processRenewals() {
    try {
      const { settings } = await this.config();
      const now = new Date();
      const ended = await this.prisma.userSvip.findMany({
        where: {
          status: { not: 'expired' },
          OR: [
            { periodEndsAt: { lte: addDays(now, -settings.graceDays) } },
            { source: 'promo', periodEndsAt: { lte: now } },
          ],
        },
        select: { userId: true },
        orderBy: { periodEndsAt: 'asc' },
        take: RENEW_BATCH,
      });
      for (const { userId } of ended) {
        await this.renewOne(userId, now, false).catch((e) =>
          this.logger.warn(`expire(${userId}) failed: ${String(e)}`),
        );
      }
      // Recharge credit may now pay for a renewal (members near the end of their period, or in grace).
      const near = await this.prisma.userSvip.findMany({
        where: {
          status: { in: ['active', 'grace'] },
          periodEndsAt: { lte: addDays(now, settings.renewDays) },
        },
        select: { userId: true },
        take: RENEW_BATCH,
      });
      for (const { userId } of near)
        await this.syncFromRecharges(userId).catch((e) =>
          this.logger.warn(`recharge sync(${userId}) failed: ${String(e)}`),
        );
    } catch (e) {
      this.logger.warn(`SVIP sweep failed: ${String(e)}`);
    }
  }

  /** Launch promo: SVIP 1 for `promoDays`, once per user (a user who ever had a membership row is skipped). */
  async grantPromo(userId: bigint): Promise<boolean> {
    const { settings, levels } = await this.config();
    if (!settings.enabled || !settings.promoEnabled || !levels.some((l) => l.level === 1)) return false;
    if (await this.prisma.userSvip.findUnique({ where: { userId }, select: { userId: true } })) return false;
    return this.prisma.$transaction(async (tx) => {
      await this.lockMember(tx, userId);
      if (await tx.userSvip.findUnique({ where: { userId }, select: { userId: true } })) return false;
      await this.giftInTx(tx, userId, 1, settings.promoDays, 'promo', false);
      return true;
    });
  }

  /** Every minute while the promo is on: the next batch of users without SVIP get it. */
  @Cron('* * * * *')
  async processPromo() {
    try {
      const { settings } = await this.config();
      if (!settings.enabled || !settings.promoEnabled) return;
      const users = await this.prisma.user.findMany({
        where: { svip: { is: null }, deletedAt: null, accountStatus: 'active' },
        select: { id: true },
        orderBy: { id: 'asc' },
        take: PROMO_BATCH,
      });
      for (const { id } of users)
        await this.grantPromo(id).catch((e) => this.logger.warn(`promo(${id}) failed: ${String(e)}`));
    } catch (e) {
      this.logger.warn(`SVIP promo sweep failed: ${String(e)}`);
    }
  }

  /** Hourly: one push 48 h and one 24 h before a free promo SVIP ends (each member falls in each window once). */
  @Cron('20 * * * *')
  async remindPromoEnding() {
    try {
      const { levels } = await this.config();
      const coins = levels.find((l) => l.level === 1)?.renewCoins ?? 0;
      const now = Date.now();
      for (const hours of [48, 24]) {
        const due = await this.prisma.userSvip.findMany({
          where: {
            source: 'promo',
            status: 'active',
            periodEndsAt: { gt: new Date(now + (hours - 1) * 3_600_000), lte: new Date(now + hours * 3_600_000) },
          },
          select: { userId: true, level: true },
          take: 5000,
        });
        for (const m of due)
          await this.fcm.sendUserNotification({
            userId: m.userId,
            title: `Your free SVIP ${m.level} ends in ${hours} hours`,
            body: coins > 0 ? `Get ${coins.toLocaleString('en-US')} coins to keep it for 30 more days.` : 'Recharge to keep it.',
            data: { type: 'svip', outcome: 'promo_ending' },
          });
      }
    } catch (e) {
      this.logger.warn(`SVIP promo reminder failed: ${String(e)}`);
    }
  }

  /** Every minute: users whose recharge just went through get their SVIP. */
  @Cron('* * * * *')
  async processRecharges() {
    try {
      const { settings } = await this.config();
      if (!settings.enabled) return;
      const since = new Date(Date.now() - 3 * 60_000);
      const [bought, sent] = await Promise.all([
        this.prisma.coinPurchaseTransaction.findMany({
          where: { status: 'success', paymentSource: 'RAZORPAY', updatedAt: { gte: since } },
          select: { userId: true },
          distinct: ['userId'],
          take: RENEW_BATCH,
        }),
        this.prisma.coinTransaction.findMany({
          where: { type: 'SELLER_TRANSFER', coinAmount: { gt: 0 }, createdAt: { gte: since } },
          select: { userId: true },
          distinct: ['userId'],
          take: RENEW_BATCH,
        }),
      ]);
      const rows = [...new Map([...bought, ...sent].map((r) => [String(r.userId), r])).values()];
      for (const { userId } of rows)
        await this.syncFromRecharges(userId).catch((e) =>
          this.logger.warn(`recharge sync(${userId}) failed: ${String(e)}`),
        );
    } catch (e) {
      this.logger.warn(`SVIP recharge sweep failed: ${String(e)}`);
    }
  }

  /**
   * One renewal attempt. A late renewal continues from the old period end, so grace days
   * are never free extra days.
   */
  async renewOne(
    userId: bigint,
    now: Date,
    manual: boolean,
  ): Promise<'renewed' | 'insufficient' | 'expired' | 'stepped_down' | 'not_due' | 'recharge_only' | 'none'> {
    const { settings, levels } = await this.config();
    let notify: { title: string; body: string } | null = null;

    const outcome = await this.prisma.$transaction(async (tx) => {
      await this.lockMember(tx, userId);
      const m = await tx.userSvip.findUnique({ where: { userId } });
      if (!m) return 'none' as const;
      const status = svipStatus(m, now, settings.graceDays);
      // Nothing is ever charged automatically. Active members may renew by hand in the last days of the
      // period; members in grace may renew by hand any time.
      if (
        (status === 'active' || status === 'grace') &&
        (!manual ||
          (status === 'active' && !inRenewWindow(m.periodEndsAt, now, settings.renewDays)))
      )
        return 'not_due' as const;
      if (status === 'expired' || status === 'none') {
        const lower = m.status !== 'expired' ? stepDownLevel(m, levels) : 0;
        if (lower > 0) {
          // Step down: the next lower level for a fresh period. Renewing it is the usual maintenance fee.
          const periodEndsAt = addDays(now, settings.periodDays);
          await tx.userSvip.update({
            where: { userId },
            data: { level: lower, status: 'active', periodStartsAt: now, periodEndsAt, lastChargeAttemptAt: null },
          });
          await this.grantItems(tx, userId, lower, graceEndsAt(periodEndsAt, settings.graceDays), true);
          notify = {
            title: `SVIP ${m.level} ended`,
            body: `You now have SVIP ${lower} for ${settings.periodDays} days.`,
          };
          return 'stepped_down' as const;
        }
        if (m.status !== 'expired') {
          await tx.userSvip.update({
            where: { userId },
            data: { status: 'expired' },
          });
          await this.revokeItems(tx, userId);
          notify = {
            title: 'SVIP ended',
            body: `Your SVIP ${m.level} has ended. Recharge to unlock it again.`,
          };
        }
        return 'expired' as const;
      }

      // Gifted / promo SVIP cost nothing, so the coin fee would renew it for free: recharge is the only way.
      if (renewsByRechargeOnly(m)) return 'recharge_only' as const;
      const price =
        levels.find((l) => l.level === m.level)?.purchasePrice ?? 0n;
      const fee = maintenanceFee(price, settings.maintenancePct);
      try {
        if (fee > 0n) {
          await this.debit(
            tx,
            userId,
            fee,
            'SVIP_MAINTENANCE',
            `SVIP ${m.level} monthly maintenance`,
            {
              ref: `svip_maint_${userId}_${m.periodEndsAt.getTime()}`,
              meta: {
                level: m.level,
                period_ended_at: m.periodEndsAt.toISOString(),
              },
            },
          );
        }
      } catch (e) {
        if ((e as { code?: string }).code !== 'INSUFFICIENT_BALANCE') throw e;
        await tx.userSvip.update({
          where: { userId },
          data: { status: 'grace', lastChargeAttemptAt: now },
        });
        if (m.status !== 'grace' && !manual) {
          notify = {
            title: 'SVIP renewal failed',
            body: `Add ${fee.toLocaleString('en-US')} coins within ${settings.graceDays} days to keep SVIP ${m.level}.`,
          };
        }
        return 'insufficient' as const;
      }
      const periodEndsAt = addDays(m.periodEndsAt, settings.periodDays);
      await tx.userSvip.update({
        where: { userId },
        data: {
          status: 'active',
          periodStartsAt: m.periodEndsAt,
          periodEndsAt,
          lastChargeAttemptAt: now,
        },
      });
      await this.grantItems(
        tx,
        userId,
        m.level,
        graceEndsAt(periodEndsAt, settings.graceDays),
        false,
      );
      notify = {
        title: 'SVIP renewed',
        body: `Your SVIP ${m.level} is renewed for ${settings.periodDays} days.`,
      };
      return 'renewed' as const;
    });

    if (notify) {
      const n: { title: string; body: string } = notify;
      await this.fcm.sendUserNotification({
        userId,
        ...n,
        data: { type: 'svip', outcome },
      });
    }
    return outcome;
  }

  // ---- My Items ----

  async items(userId: bigint) {
    const { settings } = await this.config();
    const [m, user] = await Promise.all([
      this.prisma.userSvip.findUnique({ where: { userId } }),
      this.prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: { selectedFrameId: true, selectedEntryBarId: true },
      }),
    ]);
    const level = effectiveLevel(m, new Date(), settings.graceDays);
    const [frames, bars] = level
      ? await Promise.all([
          this.prisma.frame.findMany({
            where: { slug: { in: svipFrameSlugsUpTo(level) }, isActive: true },
            select: { id: true, slug: true },
          }),
          this.svipBars(this.prisma, level),
        ])
      : [[], []];
    const frame = frames.find((f) => f.slug === svipFrameSlug(level));
    const worn = bars.find((b) => b.id === user.selectedEntryBarId);
    // `entry_bar` (one switch) stays for app versions without the bar picker.
    const shown = worn ?? bars[0];
    const { levels } = await this.config();
    return {
      level,
      art: svipArtOf(levels.find((l) => l.level === level)?.art),
      bubble: level > 0 && !!m?.bubbleOn,
      room_card: level > 0 && !!m?.roomCardOn,
      mic_wave: level > 0 && !!m?.micWaveOn,
      // Which level's design each shows (any level up to the member's own).
      bubble_level: svipStyleLevel(level, m?.bubbleLevel),
      room_card_level: svipStyleLevel(level, m?.roomCardLevel),
      mic_wave_level: svipStyleLevel(level, m?.micWaveLevel),
      // Every SVIP frame up to this level, own level first.
      frames: frames
        .map((f) => ({ id: Number(f.id), svip_level: svipLevelOfFrameSlug(f.slug), equipped: user.selectedFrameId === f.id }))
        .sort((a, b) => b.svip_level - a.svip_level),
      frame: frame
        ? { id: Number(frame.id), equipped: user.selectedFrameId === frame.id }
        : null,
      entry_bar: shown
        ? { id: Number(shown.id), equipped: !!worn }
        : null,
      entry_bars: bars.map((b) => ({
        ...entryBarMedia(b),
        svip_level: b.svipLevel,
        equipped: b.id === user.selectedEntryBarId,
      })),
    };
  }

  /**
   * Bars an SVIP level may wear: its own first, then lower levels' (SVIP N may wear any bar
   * up to N). The first one is the level's default.
   */
  private svipBars(tx: Tx | PrismaService, level: number) {
    return tx.entryBar.findMany({
      where: { svipLevel: { gt: 0, lte: level }, isActive: true },
      orderBy: [{ svipLevel: 'desc' }, ...ENTRY_BAR_ORDER],
    });
  }

  /** Switch SVIP items on / off. Frame and entry bar wear or take off the level's own item. */
  async updateItems(
    userId: bigint,
    body: {
      bubble?: unknown;
      room_card?: unknown;
      mic_wave?: unknown;
      frame?: unknown;
      entry_bar?: unknown;
      /** Wear this SVIP bar (the level offers several). */
      entry_bar_id?: unknown;
      /** Wear this SVIP frame (own level or lower). */
      frame_id?: unknown;
      /** Show this level's design (1..own level). */
      bubble_level?: unknown;
      room_card_level?: unknown;
      mic_wave_level?: unknown;
    },
  ) {
    const { settings } = await this.config();
    const flag = (v: unknown) => (typeof v === 'boolean' ? v : undefined);
    await this.prisma.$transaction(async (tx) => {
      await this.lockMember(tx, userId);
      const m = await tx.userSvip.findUnique({ where: { userId } });
      const level = effectiveLevel(m, new Date(), settings.graceDays);
      if (!level) svipError('NOT_ACTIVE', 'SVIP is not active');
      const styleLevel = (v: unknown) => {
        if (v === undefined || v === null) return undefined;
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1 || n > level) svipError('VALIDATION_ERROR', 'This design is not part of your SVIP level');
        return n;
      };
      await tx.userSvip.update({
        where: { userId },
        data: {
          bubbleOn: flag(body?.bubble),
          roomCardOn: flag(body?.room_card),
          micWaveOn: flag(body?.mic_wave),
          bubbleLevel: styleLevel(body?.bubble_level),
          roomCardLevel: styleLevel(body?.room_card_level),
          micWaveLevel: styleLevel(body?.mic_wave_level),
        },
      });
      const frameId = body?.frame_id === undefined || body?.frame_id === null ? undefined : String(body.frame_id);
      if (frameId !== undefined && !/^\d{1,18}$/.test(frameId)) svipError('VALIDATION_ERROR', 'Bad frame id');
      const wearFrame = frameId !== undefined ? true : flag(body?.frame);
      if (wearFrame !== undefined) {
        const frame = await tx.frame.findFirst({
          where: frameId !== undefined
            ? { id: BigInt(frameId), slug: { in: svipFrameSlugsUpTo(level) }, isActive: true }
            : { slug: svipFrameSlug(level), isActive: true },
        });
        if (frameId !== undefined && !frame) svipError('FRAME_NOT_AVAILABLE', 'This frame is not part of your SVIP level');
        if (frame && wearFrame) {
          // The unlock row must follow the membership: a stale expiry makes the 10-minute frame
          // sweep swap this frame for the free one right after it is worn.
          const until = graceEndsAt(m!.periodEndsAt, graceFor(m, settings.graceDays));
          await tx.userUnlockedFrame.upsert({
            where: { userId_frameId: { userId, frameId: frame.id } },
            create: { userId, frameId: frame.id, coinsPaid: 0, expiresAt: until, unlockType: 'svip' },
            update: { expiresAt: until, unlockType: 'svip' },
          });
          await tx.user.update({
            where: { id: userId },
            data: { selectedFrameId: frame.id },
          });
        } else if (frame) {
          // Off: take off whichever SVIP frame is worn.
          await tx.user.updateMany({
            where: { id: userId, selectedFrame: { category: 'svip' } },
            data: { selectedFrameId: null },
          });
        }
      }
      const bars = await this.svipBars(tx, level);
      const pickId =
        body?.entry_bar_id === undefined || body?.entry_bar_id === null
          ? undefined
          : String(body.entry_bar_id);
      if (pickId !== undefined) {
        const pick = bars.find((b) => b.id.toString() === pickId);
        if (!pick) svipError('BAR_NOT_AVAILABLE', 'This entry bar is not part of your SVIP level');
        await tx.user.update({
          where: { id: userId },
          data: { selectedEntryBarId: pick!.id },
        });
      }
      const wearBar = flag(body?.entry_bar);
      if (pickId === undefined && wearBar !== undefined) {
        const user = await tx.user.findUniqueOrThrow({
          where: { id: userId },
          select: { selectedEntryBarId: true },
        });
        const worn = bars.find((b) => b.id === user.selectedEntryBarId);
        if (wearBar && !worn && bars[0]) {
          await tx.user.update({
            where: { id: userId },
            data: { selectedEntryBarId: bars[0].id },
          });
        } else if (!wearBar && worn) {
          await tx.user.updateMany({
            where: { id: userId, selectedEntryBarId: worn.id },
            data: { selectedEntryBarId: null },
          });
        }
      }
    });
    return this.items(userId);
  }

  /**
   * Own the level's frame until `until` (end of period + grace) and drop other SVIP frames.
   * `equip` wears the level's frame and entry bar (new membership / upgrade / admin grant).
   */
  private async grantItems(
    tx: Tx,
    userId: bigint,
    level: number,
    until: Date,
    equip: boolean,
  ) {
    // A level owns its own frame and medal and every lower level's too (SVIP 3 may wear SVIP 1 / 2 items).
    const [frames, bar, medals] = await Promise.all([
      tx.frame.findMany({
        where: { slug: { in: svipFrameSlugsUpTo(level) }, isActive: true },
      }),
      this.equipBarFor(tx, userId, level),
      tx.medal.findMany({ where: { svipLevel: { gt: 0, lte: level }, isActive: true } }),
    ]);
    const frame = frames.find((f) => f.slug === svipFrameSlug(level));
    const medal = medals.find((md) => md.svipLevel === level);
    // SVIP medals above this level end now; the owned ones last the membership.
    await tx.userMedal.updateMany({
      where: { userId, source: 'svip', medalId: { notIn: medals.map((md) => md.id) } },
      data: { expiresAt: new Date(), wornSlot: null },
    });
    for (const md of medals) await grantMedal(tx, userId, md.id, until, 'svip', equip && md.id === medal?.id);
    await tx.userUnlockedFrame.updateMany({
      where: { userId, unlockType: 'svip', frameId: { notIn: frames.map((f) => f.id) } },
      data: { expiresAt: new Date() },
    });
    for (const f of frames) {
      await tx.userUnlockedFrame.upsert({
        where: { userId_frameId: { userId, frameId: f.id } },
        create: {
          userId,
          frameId: f.id,
          coinsPaid: 0,
          expiresAt: until,
          unlockType: 'svip',
        },
        update: { expiresAt: until, unlockType: 'svip' },
      });
    }
    if (equip) {
      await tx.user.update({
        where: { id: userId },
        data: {
          ...(frame ? { selectedFrameId: frame.id } : {}),
          ...(bar ? { selectedEntryBarId: bar.id } : {}),
        },
      });
    }
  }

  /**
   * Bar to wear on buy / upgrade / grant: the user's own pick if it already belongs to this
   * level, else the level's default.
   */
  private async equipBarFor(tx: Tx, userId: bigint, level: number) {
    const user = await tx.user.findUniqueOrThrow({
      where: { id: userId },
      select: { selectedEntryBar: { select: { id: true, svipLevel: true, isActive: true } } },
    });
    const own = user.selectedEntryBar;
    if (own && own.isActive && own.svipLevel === level) return own;
    return tx.entryBar.findFirst({
      where: { svipLevel: level, isActive: true },
      orderBy: ENTRY_BAR_ORDER,
    });
  }

  /** Membership ended: SVIP frames expire now; worn SVIP frame / entry bar come off. */
  private async revokeItems(tx: Tx, userId: bigint) {
    await tx.userMedal.updateMany({
      where: { userId, source: 'svip' },
      data: { expiresAt: new Date(), wornSlot: null },
    });
    await tx.userUnlockedFrame.updateMany({
      where: { userId, unlockType: 'svip' },
      data: { expiresAt: new Date() },
    });
    await tx.user.updateMany({
      where: { id: userId, selectedFrame: { category: 'svip' } },
      data: { selectedFrameId: null },
    });
    await tx.user.updateMany({
      where: { id: userId, selectedEntryBar: { svipLevel: { gt: 0 } } },
      data: { selectedEntryBarId: null },
    });
  }

  // ---- admin ----

  /**
   * Give a level for N days without charging. With `rechargeCoins` the user is also credited those coins
   * ("SVIP with recharge"). Logged in svip_gifts and audited in the ledger.
   */
  async adminGrant(
    userRef: string,
    level: number,
    days: number,
    adminId: bigint,
    rechargeCoins = 0n,
  ) {
    const userId = await this.resolveUser(userRef);
    if (rechargeCoins < 0n || rechargeCoins > 1_000_000_000n)
      svipError('VALIDATION_ERROR', 'recharge coins must be 0..1,000,000,000');
    await this.prisma.$transaction(async (tx) => {
      await this.lockMember(tx, userId);
      const gift = await this.giftInTx(tx, userId, level, days, 'admin', true);
      const requestId = randomUUID();
      if (rechargeCoins > 0n)
        await this.ledger.creditCoins(tx, userId, rechargeCoins, 'SVIP_ADMIN', 'Recharge from admin', `svip_admin_rc_${requestId}`, undefined, {
          source: 'svip',
          currency: 'coins',
          admin_id: adminId.toString(),
        });
      await tx.svipGift.create({
        data: { giverId: adminId, giverRole: 'admin', userId, level, days, kind: gift.kind, rechargeCoins, requestId },
      });
      await this.audit(tx, userId, 'grant', adminId, { level, days, recharge_coins: rechargeCoins.toString() });
    });
    return this.adminMember(userId);
  }

  /**
   * Gives (or upgrades / extends) a membership without a recharge. The caller holds `lockMember` and owns the
   * transaction, so a seller can charge its own balance in the same commit. `allowLower` is admin-only.
   */
  async giftInTx(
    tx: Tx,
    userId: bigint,
    level: number,
    days: number,
    source: 'admin' | 'seller' | 'promo',
    allowLower: boolean,
  ) {
    const { levels, settings } = await this.config();
    if (!levels.some((l) => l.level === level))
      svipError('LEVEL_NOT_FOUND', 'SVIP level not found');
    if (!Number.isInteger(days) || days < 1 || days > 365)
      svipError('VALIDATION_ERROR', 'days must be 1..365');
    const now = new Date();
    const m = await tx.userSvip.findUnique({ where: { userId } });
    const status = svipStatus(m, now, settings.graceDays);
    const live = status === 'active' || status === 'grace';
    const plan = planGift(m, live, level, days, now, allowLower);
    if (plan === 'lower')
      svipError('LOWER_LEVEL', `The user already has a higher SVIP (level ${m!.level})`);
    const fresh = plan.kind === 'new';
    const data = {
      level,
      status: 'active',
      periodStartsAt: fresh ? now : m!.periodStartsAt,
      periodEndsAt: plan.periodEndsAt,
      lastChargeAttemptAt: null,
      source,
      ...(fresh ? ALL_ITEMS_ON : {}),
    };
    await tx.userSvip.upsert({ where: { userId }, create: { userId, ...data }, update: data });
    await this.grantItems(
      tx,
      userId,
      level,
      graceEndsAt(plan.periodEndsAt, graceFor({ source }, settings.graceDays)),
      // A higher level wears its own frame / bar (it used to keep the old level's).
      fresh || plan.kind === 'upgrade',
    );
    return { kind: plan.kind, periodEndsAt: plan.periodEndsAt };
  }

  async adminRevoke(userId: bigint, adminId: bigint) {
    await this.prisma.$transaction(async (tx) => {
      await this.lockMember(tx, userId);
      const m = await tx.userSvip.findUnique({ where: { userId } });
      if (!m) svipError('NOT_FOUND', 'User has no SVIP');
      await tx.userSvip.update({
        where: { userId },
        data: { status: 'expired', periodEndsAt: new Date() },
      });
      await this.revokeItems(tx, userId);
      await this.audit(tx, userId, 'revoke', adminId, { level: m.level });
    });
    return this.adminMember(userId);
  }

  async adminMembers(q: { status?: string; page?: string; limit?: string }) {
    const take = Math.min(Math.max(Number(q.limit ?? 25) || 25, 1), 100);
    const page = Math.max(Number(q.page ?? 1) || 1, 1);
    const where: Prisma.UserSvipWhereInput =
      q.status && ['active', 'grace', 'expired'].includes(q.status)
        ? { status: q.status }
        : {};
    const [rows, total] = await Promise.all([
      this.prisma.userSvip.findMany({
        where,
        include: {
          user: {
            select: {
              displayId: true,
              displayName: true,
              name: true,
              avatarUrl: true,
            },
          },
        },
        orderBy: { periodEndsAt: 'asc' },
        take,
        skip: (page - 1) * take,
      }),
      this.prisma.userSvip.count({ where }),
    ]);
    const { settings } = await this.config();
    const now = new Date();
    return {
      total,
      page,
      items: rows.map((r) => this.memberForApi(r, now, settings.graceDays)),
    };
  }

  private async adminMember(userId: bigint) {
    const { settings } = await this.config();
    const r = await this.prisma.userSvip.findUniqueOrThrow({
      where: { userId },
      include: {
        user: {
          select: {
            displayId: true,
            displayName: true,
            name: true,
            avatarUrl: true,
          },
        },
      },
    });
    return this.memberForApi(r, new Date(), settings.graceDays);
  }

  private memberForApi(
    r: Membership & {
      userId: bigint;
      periodStartsAt: Date;
      user: {
        displayId: string;
        displayName: string | null;
        name: string | null;
        avatarUrl: string | null;
      };
    },
    now: Date,
    graceDays: number,
  ) {
    return {
      user_id: r.userId.toString(),
      display_id: r.user.displayId,
      name: r.user.displayName ?? r.user.name,
      avatar_url: r.user.avatarUrl,
      level: r.level,
      status: svipStatus(r, now, graceDays),
      effective_level: effectiveLevel(r, now, graceDays),
      period_starts_at: r.periodStartsAt.toISOString(),
      period_ends_at: r.periodEndsAt.toISOString(),
      source: r.source,
    };
  }

  /** Public display ID first (what admins see in the app), then the account id. */
  async resolveUser(ref: string): Promise<bigint> {
    const s = String(ref ?? '').trim();
    if (!s) svipError('VALIDATION_ERROR', 'user is required');
    const byDisplay = await this.prisma.user.findUnique({
      where: { displayId: s },
      select: { id: true },
    });
    if (byDisplay) return byDisplay.id;
    if (/^\d{1,18}$/.test(s)) {
      const byId = await this.prisma.user.findUnique({
        where: { id: BigInt(s) },
        select: { id: true },
      });
      if (byId) return byId.id;
    }
    svipError('USER_NOT_FOUND', 'User not found');
  }

  // ---- helpers ----

  private monthlyRef(month: string) {
    return `svip_monthly_${month}`;
  }

  private dailyRef(day: string) {
    return `svip_daily_${day}`;
  }

  /** Serialises every SVIP write for one user (purchase, renew, claim, admin, cron). */
  async lockMember(tx: Tx, userId: bigint) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`svip_${userId}`}))`;
  }

  private async debit(
    tx: Tx,
    userId: bigint,
    amount: bigint,
    type: string,
    title: string,
    opts: { ref: string; meta: Record<string, unknown> },
  ) {
    // No XP source: buying a status is not gift / store spend.
    await this.ledger.debitCoins(
      tx,
      userId,
      amount,
      type,
      title,
      opts.ref,
      undefined,
      {
        source: 'svip',
        currency: 'coins',
        ...opts.meta,
      },
    );
  }

  private async audit(
    tx: Tx,
    userId: bigint,
    action: string,
    adminId: bigint,
    meta: Record<string, unknown>,
  ) {
    await this.ledger.writeLedger(tx, {
      userId,
      type: 'SVIP_ADMIN',
      title: `SVIP ${action} by admin`,
      coinAmount: 0,
      meta: { source: 'svip', action, admin_id: adminId.toString(), ...meta },
    });
  }
}
