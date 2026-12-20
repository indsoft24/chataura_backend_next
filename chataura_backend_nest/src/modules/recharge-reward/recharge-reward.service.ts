import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { clearAdminSettingsCache } from '../../common/cache/admin-settings-cache';
import { FcmService } from '../../common/fcm/fcm.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { catalogClientFields } from '../../common/utils/catalog-media';
import { SvipService } from '../svip/svip.service';
import { REWARD_ONLY_FRAME_CATEGORIES } from '../wallet/ledger.service';
import {
  RECHARGE_REWARD_KEYS,
  RechargeRewardSettings,
  extendFrom,
  rechargeRewardSettings,
  rewardFor,
  shortenBy,
} from './recharge-reward.rules';

type Tx = Prisma.TransactionClient;
type Lot = { key: string; created_at: Date; minor: number | null; currency: string | null; coins: bigint | null };

/** Frames from their own system can't be given here (they would not show anyway). */
const NOT_GIVABLE_FRAMES = new Set([...REWARD_ONLY_FRAME_CATEGORIES, 'relationship']);
/** Recharges this old are not looked at any more (a late Razorpay credit within this still counts). */
const LOOK_BACK_MS = 3 * 86_400_000;

@Injectable()
export class RechargeRewardService {
  private readonly logger = new Logger(RechargeRewardService.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly svip: SvipService,
    private readonly fcm: FcmService,
  ) {}

  private async settings(db: Tx | PrismaService = this.prisma) {
    const row = await db.adminSetting.findUnique({ where: { id: 1 }, select: { extraSettings: true } });
    return rechargeRewardSettings(row?.extraSettings);
  }

  /** Recharges (Razorpay purchases, coins a seller sent) since `start`, not yet looked at. Same lots as SVIP. */
  private lotsSql(start: Date, userId?: bigint) {
    const since = new Date(Math.max(start.getTime(), Date.now() - LOOK_BACK_MS));
    const byUserP = userId ? Prisma.sql`AND p.user_id = ${userId}` : Prisma.empty;
    const byUserT = userId ? Prisma.sql`AND t.user_id = ${userId}` : Prisma.empty;
    return Prisma.sql`
      SELECT * FROM (
        SELECT p.user_id, 'p:' || p.id AS key, p.created_at, p.amount_minor AS minor, p.currency, NULL::bigint AS coins
          FROM coin_purchase_transactions p
         WHERE p.status = 'success' AND p.payment_source = 'RAZORPAY'
           AND p.created_at >= ${start} AND p.updated_at >= ${since} ${byUserP}
        UNION ALL
        SELECT t.user_id, 't:' || t.id, t.created_at, NULL, NULL, t.coin_amount
          FROM coin_transactions t
         WHERE t.type = 'SELLER_TRANSFER' AND t.status = 'success' AND t.coin_amount > 0
           AND t.created_at >= ${since} ${byUserT}
           AND t.meta->>'sender_id' IS NOT NULL AND COALESCE(t.meta->>'source', '') <> 'svip'
      ) x
      WHERE NOT EXISTS (SELECT 1 FROM recharge_reward_lots r WHERE r.lot_key = x.key)`;
  }

  /** Every minute: reward new recharges, and take rewards back from refunded ones. */
  @Cron('* * * * *')
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const s = await this.settings();
      if (s.enabled && s.startAt) {
        const users = await this.prisma.$queryRaw<{ user_id: bigint }[]>`
          SELECT DISTINCT user_id FROM (${this.lotsSql(s.startAt)}) l LIMIT 100`;
        for (const { user_id } of users)
          await this.processUser(user_id, s).catch((e) =>
            this.logger.warn(`recharge reward(${user_id}) failed: ${String(e)}`),
          );
      }
      // Refunds are taken back even when the switch is off.
      await this.revokeRefunded();
    } catch (e) {
      this.logger.warn(`recharge reward sweep failed: ${String(e)}`);
    } finally {
      this.running = false;
    }
  }

  async processUser(userId: bigint, s: RechargeRewardSettings) {
    // SVIP takes what it needs first; a recharge it used earns nothing here.
    await this.svip.syncFromRecharges(userId).catch((e) => this.logger.warn(`svip sync(${userId}): ${String(e)}`));
    const notes: Array<{ title: string; body: string }> = [];
    await this.prisma.$transaction(async (tx) => {
      await this.svip.lockMember(tx, userId); // SVIP can't take these recharges while we decide
      const lots = await tx.$queryRaw<Lot[]>`SELECT * FROM (${this.lotsSql(s.startAt!, userId)}) l ORDER BY created_at, key`;
      if (lots.length === 0) return;
      const [spent, frame, bar] = await Promise.all([
        tx.svipCoinSpend.findMany({ where: { lotKey: { in: lots.map((l) => l.key) } }, select: { lotKey: true } }),
        s.firstFrameId ? tx.frame.findFirst({ where: { id: s.firstFrameId, isActive: true } }) : null,
        s.bigEntryBarId ? tx.entryBar.findFirst({ where: { id: s.bigEntryBarId, isActive: true, svipLevel: 0 } }) : null,
      ]);
      const svipUsed = new Set(spent.map((x) => x.lotKey));
      let firstEligible = await this.firstEligible(tx, userId, s.startAt!);
      const now = new Date();
      for (const lot of lots) {
        const amountInr =
          lot.coins != null
            ? Number(lot.coins) / s.sellerCoinsPerInr
            : (lot.currency ?? '').toUpperCase() === 'INR'
              ? Number(lot.minor ?? 0) / 100
              : 0; // shortcut: non-INR Razorpay payments earn nothing (same as cash card); convert if they start selling abroad
        const r = rewardFor(s, { amountInr, svipUsed: svipUsed.has(lot.key), firstEligible });
        const giveFrame = r.frame && !!frame;
        const giveBar = r.entryBar && !!bar;
        const frameDays = giveFrame ? await this.addFrameDays(tx, userId, frame!.id, s.firstDays, now) : 0;
        const barDays = giveBar ? await this.addEntryBarDays(tx, userId, bar!.id, s.bigDays, now) : 0;
        if (giveFrame) firstEligible = false;
        await tx.rechargeRewardLot.create({
          data: {
            userId,
            lotKey: lot.key,
            amountInr: new Prisma.Decimal(amountInr.toFixed(2)),
            status: svipUsed.has(lot.key) ? 'svip' : giveFrame || giveBar ? 'granted' : 'none',
            frameId: giveFrame ? frame!.id : null,
            frameDays,
            entryBarId: giveBar ? bar!.id : null,
            entryBarDays: barDays,
          },
        });
        if (giveFrame)
          notes.push({
            title: `Free frame for ${s.firstDays} days`,
            body: `Thanks for your first recharge! "${frame!.name}" is yours for ${s.firstDays} days.`,
          });
        if (giveBar)
          notes.push({
            title: `Free entry video for ${s.bigDays} days`,
            body: `Your recharge of Rs ${s.bigMinInr}+ unlocked "${bar!.name}" for ${s.bigDays} days.`,
          });
      }
    });
    for (const n of notes)
      await this.fcm.sendUserNotification({ userId, ...n, data: { type: 'recharge_reward' } });
  }

  /** Never had the first-recharge frame, and no recharge before the offer started (old payers don't count as "first"). */
  private async firstEligible(db: Tx | PrismaService, userId: bigint, start: Date) {
    const [had] = await db.$queryRaw<{ n: number }[]>`
      SELECT (
        EXISTS (SELECT 1 FROM recharge_reward_lots WHERE user_id = ${userId} AND frame_id IS NOT NULL)
        OR EXISTS (SELECT 1 FROM coin_purchase_transactions WHERE user_id = ${userId} AND status = 'success'
                     AND payment_source = 'RAZORPAY' AND created_at < ${start})
        OR EXISTS (SELECT 1 FROM coin_transactions WHERE user_id = ${userId} AND type = 'SELLER_TRANSFER'
                     AND status = 'success' AND coin_amount > 0 AND created_at < ${start}
                     AND meta->>'sender_id' IS NOT NULL AND COALESCE(meta->>'source', '') <> 'svip')
      )::int AS n`;
    return had.n === 0;
  }

  /** Days added (0 when the user already has the frame for good). Also used by offer packages (popup). */
  async addFrameDays(tx: Tx, userId: bigint, frameId: bigint, days: number, now: Date, unlockType = 'recharge_reward') {
    const owned = await tx.userUnlockedFrame.findUnique({ where: { userId_frameId: { userId, frameId } } });
    if (owned && owned.expiresAt == null) return 0;
    const expiresAt = extendFrom(owned?.expiresAt ?? null, now, days);
    if (owned) await tx.userUnlockedFrame.update({ where: { id: owned.id }, data: { expiresAt } });
    else
      await tx.userUnlockedFrame.create({
        data: { userId, frameId, coinsPaid: 0, unlockType, durationDays: days, expiresAt },
      });
    return days;
  }

  async addEntryBarDays(tx: Tx, userId: bigint, entryBarId: bigint, days: number, now: Date) {
    const owned = await tx.userEntryBar.findUnique({ where: { userId_entryBarId: { userId, entryBarId } } });
    const expiresAt = extendFrom(owned?.expiresAt ?? null, now, days);
    await tx.userEntryBar.upsert({
      where: { userId_entryBarId: { userId, entryBarId } },
      create: { userId, entryBarId, expiresAt, coinsPaid: 0n },
      update: { expiresAt },
    });
    await this.syncWornBar(tx, userId, entryBarId, expiresAt);
    return days;
  }

  /** The room reads the worn bar's end from the user row (see selectEntryBar). */
  private syncWornBar(tx: Tx, userId: bigint, entryBarId: bigint, until: Date) {
    return tx.user.updateMany({
      where: { id: userId, selectedEntryBarId: entryBarId, selectedEntryBarPaidUntil: { not: null } },
      data: { selectedEntryBarPaidUntil: until },
    });
  }

  /** Razorpay refunded (admin "Sync with Razorpay" sets it): the frame / bar lose exactly the days given. */
  async revokeRefunded() {
    const rows = await this.prisma.$queryRaw<{ id: bigint }[]>`
      SELECT r.id FROM recharge_reward_lots r
        JOIN coin_purchase_transactions p ON r.lot_key = 'p:' || p.id
       WHERE r.status = 'granted' AND p.gateway_status = 'refunded'
       LIMIT 50`;
    for (const { id } of rows) {
      await this.prisma.$transaction(async (tx) => {
        const claim = await tx.rechargeRewardLot.updateMany({
          where: { id, status: 'granted' },
          data: { status: 'revoked', revokedAt: new Date() },
        });
        if (claim.count === 0) return;
        const r = await tx.rechargeRewardLot.findUniqueOrThrow({ where: { id } });
        if (r.frameId && r.frameDays > 0) {
          const f = await tx.userUnlockedFrame.findUnique({
            where: { userId_frameId: { userId: r.userId, frameId: r.frameId } },
          });
          if (f?.expiresAt)
            await tx.userUnlockedFrame.update({ where: { id: f.id }, data: { expiresAt: shortenBy(f.expiresAt, r.frameDays) } });
        }
        if (r.entryBarId && r.entryBarDays > 0) {
          const b = await tx.userEntryBar.findUnique({
            where: { userId_entryBarId: { userId: r.userId, entryBarId: r.entryBarId } },
          });
          if (b) {
            const until = shortenBy(b.expiresAt, r.entryBarDays);
            await tx.userEntryBar.update({ where: { id: b.id }, data: { expiresAt: until } });
            await this.syncWornBar(tx, r.userId, r.entryBarId, until);
          }
        }
      });
      this.logger.log(`recharge reward ${id} taken back (refund)`);
    }
  }

  /** For the recharge screen: what this user can still win. */
  async offers(userId: bigint) {
    const s = await this.settings();
    if (!s.enabled || !s.startAt) return { enabled: false, first_recharge: null, big_recharge: null };
    const [frame, bar, first] = await Promise.all([
      s.firstFrameId ? this.prisma.frame.findFirst({ where: { id: s.firstFrameId, isActive: true } }) : null,
      s.bigEntryBarId
        ? this.prisma.entryBar.findFirst({ where: { id: s.bigEntryBarId, isActive: true, svipLevel: 0 } })
        : null,
      this.firstEligible(this.prisma, userId, s.startAt),
    ]);
    return {
      enabled: true,
      first_recharge:
        frame && first
          ? {
              min_inr: s.firstMinInr,
              days: s.firstDays,
              frame: { id: Number(frame.id), name: frame.name, ...catalogClientFields(frame.imageUrl, frame.animationUrl) },
            }
          : null,
      big_recharge: bar
        ? {
            min_inr: s.bigMinInr,
            days: s.bigDays,
            entry_bar: { id: Number(bar.id), name: bar.name, ...catalogClientFields(bar.imageUrl, bar.animationUrl) },
          }
        : null,
    };
  }

  // ---- admin panel ----

  async adminGet() {
    const s = await this.settings();
    const k = RECHARGE_REWARD_KEYS;
    const given = await this.prisma.rechargeRewardLot.groupBy({ by: ['status'], _count: { _all: true } });
    return {
      settings: {
        [k.enabled]: s.enabled,
        [k.startAt]: s.startAt?.toISOString() ?? null,
        [k.firstMinInr]: s.firstMinInr,
        [k.firstFrameId]: s.firstFrameId ? Number(s.firstFrameId) : null,
        [k.firstDays]: s.firstDays,
        [k.bigMinInr]: s.bigMinInr,
        [k.bigEntryBarId]: s.bigEntryBarId ? Number(s.bigEntryBarId) : null,
        [k.bigDays]: s.bigDays,
        [k.sellerCoinsPerInr]: s.sellerCoinsPerInr,
      },
      // Recharges looked at, by outcome: granted | none | svip | revoked.
      counts: Object.fromEntries(given.map((g) => [g.status, g._count._all])),
    };
  }

  async adminUpdate(body: { settings?: Record<string, unknown> }, actorId: bigint) {
    const input = body?.settings ?? {};
    const k = RECHARGE_REWARD_KEYS;
    const bad = (m: string): never => {
      throw new BadRequestException({ success: false, error: { code: 'INVALID', message: m } });
    };
    const posNum = (key: string, max: number, int = false) => {
      const n = Number(input[key]);
      if (!Number.isFinite(n) || n < 1 || n > max || (int && !Number.isInteger(n))) bad(`${key} must be 1–${max}`);
      return n;
    };
    const optId = (key: string) => {
      const v = input[key];
      if (v === null || v === '' || v === undefined || v === 0) return null;
      if (!/^\d{1,18}$/.test(String(v))) bad(`${key} is not a valid id`);
      return BigInt(String(v));
    };
    const frameId = optId(k.firstFrameId);
    const barId = optId(k.bigEntryBarId);
    if (frameId) {
      const f = await this.prisma.frame.findUnique({ where: { id: frameId } });
      if (!f?.isActive) bad('That frame does not exist or is off');
      if (NOT_GIVABLE_FRAMES.has((f!.category ?? '').toLowerCase())) bad('Reward, role, CP and SVIP frames cannot be given here');
    }
    if (barId) {
      const b = await this.prisma.entryBar.findUnique({ where: { id: barId } });
      if (!b?.isActive) bad('That entry bar does not exist or is off');
      if (b!.svipLevel > 0) bad('SVIP entry bars cannot be given here');
    }
    const enabled = input[k.enabled] === true || input[k.enabled] === 'true';
    if (enabled && !frameId && !barId) bad('Pick a frame or an entry bar before turning this on');
    const next = {
      [k.enabled]: enabled,
      [k.firstMinInr]: posNum(k.firstMinInr, 1_000_000),
      [k.firstFrameId]: frameId ? Number(frameId) : null,
      [k.firstDays]: posNum(k.firstDays, 365, true),
      [k.bigMinInr]: posNum(k.bigMinInr, 1_000_000),
      [k.bigEntryBarId]: barId ? Number(barId) : null,
      [k.bigDays]: posNum(k.bigDays, 365, true),
      [k.sellerCoinsPerInr]: posNum(k.sellerCoinsPerInr, 100_000_000, true),
    };
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.adminSetting.findUnique({ where: { id: 1 } });
      const extra = (row?.extraSettings as Record<string, unknown> | null) ?? {};
      const wasOn = rechargeRewardSettings(extra).enabled;
      const merged = {
        ...extra,
        ...next,
        // Each switch-on starts fresh: recharges before it never pay, people who paid before are not "first".
        ...(enabled && !wasOn ? { [k.startAt]: new Date().toISOString() } : {}),
      };
      await tx.adminSetting.upsert({ where: { id: 1 }, create: { id: 1, extraSettings: merged }, update: { extraSettings: merged } });
    });
    clearAdminSettingsCache();
    this.logger.log(`Recharge rewards updated by admin ${actorId}`);
    return this.adminGet();
  }
}
