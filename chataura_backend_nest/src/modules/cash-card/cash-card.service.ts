import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { FcmService } from '../../common/fcm/fcm.service';
import { referrerIsActive } from '../user/referral.rules';
import { uplineOf } from '../user/referral-tree';
import { cashCardError } from './cash-card.errors';
import {
  type CashCardSettings,
  type CashCardSkip,
  cashCardSettings,
  levelShare,
  rupees,
  sellerCoinsToPaise,
} from './cash-card.rules';

type Tx = Prisma.TransactionClient;

/** Recharges looked at per worker run. */
const EARN_BATCH = 200;
/**
 * The worker re-reads this many coin_transactions ids behind its cursor each run, so a recharge
 * whose transaction committed a little after a newer one is still found (the unique source row
 * stops anything being paid twice).
 */
const LOOKBACK_IDS = 5000n;
const SWEEP_BATCH = 500;
const DAY_MS = 86_400_000;

interface WalletRow {
  user_id: bigint;
  balance_paise: bigint;
  expires_at: Date | null;
}

interface RechargeRow {
  id: bigint;
  userId: bigint;
  type: string;
  coinAmount: bigint;
  referenceId: string | null;
  meta: Prisma.JsonValue;
}

/**
 * Referral cash card (docs/REFERRAL_CASH_CARD_MASTER_PLAN.md in the app repo): pays the upline of
 * every real recharge (Razorpay, or coins from a seller) and runs the 7-day expiry.
 * Every balance change goes through `credit` / `debit` here, under a row lock on the wallet.
 */
@Injectable()
export class CashCardService {
  private readonly logger = new Logger(CashCardService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly fcm: FcmService,
  ) {}

  async settings(
    client: Pick<Tx, 'adminSetting'> = this.prisma,
  ): Promise<CashCardSettings> {
    const row = await client.adminSetting.findUnique({
      where: { id: 1 },
      select: { extraSettings: true },
    });
    return cashCardSettings(row?.extraSettings);
  }

  // ---------------------------------------------------------------- wallet core

  /** Creates the wallet if needed and locks it for this transaction. */
  async lockWallet(tx: Tx, userId: bigint): Promise<WalletRow> {
    await tx.$executeRaw`INSERT INTO cash_card_wallets (user_id) VALUES (${userId}) ON CONFLICT DO NOTHING`;
    const rows = await tx.$queryRaw<WalletRow[]>`
      SELECT user_id, balance_paise, expires_at FROM cash_card_wallets WHERE user_id = ${userId} FOR UPDATE`;
    return rows[0];
  }

  /** Ends a cycle whose time is up: the whole balance goes, written as one EXPIRE row. */
  async expireIfDue(
    tx: Tx,
    w: WalletRow,
    now = new Date(),
  ): Promise<WalletRow> {
    if (!w.expires_at || w.expires_at > now) return w;
    if (w.balance_paise > 0n) {
      await tx.cashCardLedger.create({
        data: {
          userId: w.user_id,
          kind: 'EXPIRE',
          amountPaise: -w.balance_paise,
          balanceAfter: 0n,
          referenceId: `expire:${w.expires_at.getTime()}`,
          meta: { expired_at: w.expires_at.toISOString() },
        },
      });
    }
    await tx.cashCardWallet.update({
      where: { userId: w.user_id },
      data: { balancePaise: 0n, expiresAt: null, expiryWarnedAt: null },
    });
    return { ...w, balance_paise: 0n, expires_at: null };
  }

  /**
   * Adds to a wallet (already locked by the caller or locked here). A user's first card of a cycle
   * starts the clock; sellers never get one.
   */
  async credit(
    tx: Tx,
    p: {
      userId: bigint;
      amountPaise: bigint;
      kind: 'EARN' | 'FROM_USER' | 'ADMIN_ADJUST';
      referenceId: string;
      isSeller: boolean;
      validDays: number;
      sourceId?: bigint;
      level?: number;
      otherUserId?: bigint;
      adminId?: bigint;
      reason?: string;
      meta?: Prisma.InputJsonValue;
    },
    now = new Date(),
  ) {
    let w = await this.lockWallet(tx, p.userId);
    w = await this.expireIfDue(tx, w, now);
    const balance = w.balance_paise + p.amountPaise;
    const expiresAt = p.isSeller
      ? null
      : (w.expires_at ?? new Date(now.getTime() + p.validDays * DAY_MS));
    await tx.cashCardWallet.update({
      where: { userId: p.userId },
      data: {
        balancePaise: balance,
        expiresAt,
        ...(w.expires_at ? {} : { expiryWarnedAt: null }),
      },
    });
    await tx.cashCardLedger.create({
      data: {
        userId: p.userId,
        kind: p.kind,
        amountPaise: p.amountPaise,
        balanceAfter: balance,
        referenceId: p.referenceId,
        sourceId: p.sourceId ?? null,
        level: p.level ?? null,
        otherUserId: p.otherUserId ?? null,
        adminId: p.adminId ?? null,
        reason: p.reason ?? null,
        meta: p.meta,
      },
    });
    return { balance, expiresAt };
  }

  /**
   * Takes money off a wallet (closing an ended cycle first). Normally refuses more than the balance;
   * `takeWhatIsLeft` (refund reverse) takes up to the balance instead and reports what it took.
   * Spent to 0 = the cycle is over: the next card starts a fresh clock.
   */
  async debit(
    tx: Tx,
    p: {
      userId: bigint;
      amountPaise: bigint;
      kind: 'REDEEM' | 'TO_SELLER' | 'SETTLE' | 'REVERSE' | 'ADMIN_ADJUST';
      referenceId: string;
      takeWhatIsLeft?: boolean;
      sourceId?: bigint;
      level?: number;
      otherUserId?: bigint;
      coins?: bigint;
      packageId?: bigint;
      adminId?: bigint;
      reason?: string;
      meta?: Prisma.InputJsonValue;
    },
    now = new Date(),
  ): Promise<{ taken: bigint; balance: bigint }> {
    let w = await this.lockWallet(tx, p.userId);
    w = await this.expireIfDue(tx, w, now);
    if (w.balance_paise < p.amountPaise && !p.takeWhatIsLeft) {
      cashCardError(
        'INSUFFICIENT_BALANCE',
        `The cash card has only ${rupees(w.balance_paise)}.`,
      );
    }
    const taken =
      w.balance_paise < p.amountPaise ? w.balance_paise : p.amountPaise;
    if (taken <= 0n) return { taken: 0n, balance: w.balance_paise };
    const balance = w.balance_paise - taken;
    await tx.cashCardWallet.update({
      where: { userId: p.userId },
      data: {
        balancePaise: balance,
        ...(balance === 0n ? { expiresAt: null, expiryWarnedAt: null } : {}),
      },
    });
    await tx.cashCardLedger.create({
      data: {
        userId: p.userId,
        kind: p.kind,
        amountPaise: -taken,
        balanceAfter: balance,
        referenceId: p.referenceId,
        sourceId: p.sourceId ?? null,
        level: p.level ?? null,
        otherUserId: p.otherUserId ?? null,
        coins: p.coins ?? null,
        packageId: p.packageId ?? null,
        adminId: p.adminId ?? null,
        reason: p.reason ?? null,
        meta: p.meta,
      },
    });
    return { taken, balance };
  }

  // ---------------------------------------------------------------- earning worker

  @Cron('* * * * *')
  async processRecharges() {
    try {
      await this.runEarnBatch();
    } catch (e) {
      this.logger.warn(`cash card earn run failed: ${String(e)}`);
    }
  }

  /** One worker run. Returns how many recharges were looked at. */
  async runEarnBatch(limit = EARN_BATCH): Promise<number> {
    const s = await this.settings();
    const [{ max }] = await this.prisma.$queryRaw<
      { max: bigint | null }[]
    >`SELECT MAX(id) AS max FROM coin_transactions`;
    const maxId = max ?? 0n;
    const cursor = await this.prisma.cashCardCursor.findUnique({
      where: { id: 1 },
    });

    // Switched off (or never started): move past everything, so switching on never pays the gap.
    if (!s.enabled || !s.startAt || !cursor) {
      await this.prisma.cashCardCursor.upsert({
        where: { id: 1 },
        create: { id: 1, lastTxId: maxId, floorTxId: maxId },
        update:
          s.enabled && s.startAt ? {} : { lastTxId: maxId, floorTxId: maxId },
      });
      return 0;
    }

    const from =
      cursor.lastTxId - LOOKBACK_IDS > cursor.floorTxId
        ? cursor.lastTxId - LOOKBACK_IDS
        : cursor.floorTxId;
    const rows = await this.prisma.$queryRaw<RechargeRow[]>`
      SELECT t.id, t.user_id AS "userId", t.type, t.coin_amount AS "coinAmount",
             t.reference_id AS "referenceId", t.meta
        FROM coin_transactions t
       WHERE t.id > ${from} AND t.id <= ${maxId}
         AND t.type IN ('RECHARGE', 'SELLER_TRANSFER')
         AND t.coin_amount > 0 AND t.status = 'success'
         AND t.created_at >= ${s.startAt}
         AND NOT EXISTS (SELECT 1 FROM cash_card_sources c WHERE c.coin_transaction_id = t.id)
       ORDER BY t.id
       LIMIT ${limit}`;

    for (const r of rows) {
      await this.processRecharge(r, s).catch((e) =>
        this.logger.warn(`cash card source tx ${r.id} failed: ${String(e)}`),
      );
    }
    // A full batch may leave more behind it: only move up to what was read.
    const next = rows.length === limit ? rows[rows.length - 1].id : maxId;
    if (next > cursor.lastTxId) {
      await this.prisma.cashCardCursor.update({
        where: { id: 1 },
        data: { lastTxId: next },
      });
    }
    return rows.length;
  }

  /** Turns one coin_transactions row into a source row and pays the upline, all in one transaction. */
  async processRecharge(
    r: RechargeRow,
    s: CashCardSettings,
    now = new Date(),
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const { kind, amountPaise, skip } = await this.classify(tx, r, s);
      const [src] = await tx.$queryRaw<{ id: bigint }[]>`
        INSERT INTO cash_card_sources (coin_transaction_id, payer_id, kind, amount_paise, status, skip_reason)
        VALUES (${r.id}, ${r.userId}, ${kind}, ${amountPaise}, ${skip ? 'skipped' : 'paid'}, ${skip ?? null})
        ON CONFLICT (coin_transaction_id) DO NOTHING
        RETURNING id`;
      if (!src || skip) return; // already handled, or nothing to pay

      const paid = await this.payUpline(
        tx,
        src.id,
        r.userId,
        amountPaise,
        s,
        now,
      );
      if (paid.total === 0n) {
        await tx.cashCardSource.update({
          where: { id: src.id },
          data: { status: 'skipped', skipReason: paid.reason },
        });
      } else {
        await tx.cashCardSource.update({
          where: { id: src.id },
          data: { paidPaise: paid.total },
        });
      }
    });
  }

  private async classify(
    tx: Tx,
    r: RechargeRow,
    s: CashCardSettings,
  ): Promise<{ kind: string; amountPaise: bigint; skip: CashCardSkip | null }> {
    const payer = await tx.user.findUnique({
      where: { id: r.userId },
      select: { role: true },
    });
    if (r.type === 'RECHARGE') {
      const purchase = r.referenceId
        ? await tx.coinPurchaseTransaction.findFirst({
            where: {
              razorpayPaymentId: r.referenceId,
              userId: r.userId,
              status: 'success',
            },
            select: {
              paymentSource: true,
              currency: true,
              amountMinor: true,
              gatewayStatus: true,
            },
          })
        : null;
      const amountPaise = BigInt(purchase?.amountMinor ?? 0);
      const skip: CashCardSkip | null = !purchase
        ? 'no_purchase'
        : purchase.gatewayStatus === 'refunded'
          ? 'refunded'
          : purchase.paymentSource !== 'RAZORPAY'
            ? 'not_razorpay'
            : purchase.currency.toUpperCase() !== 'INR'
              ? 'not_inr'
              : payer?.role === 'seller'
                ? 'payer_seller'
                : amountPaise <= 0n
                  ? 'zero_amount'
                  : null;
      return { kind: 'razorpay', amountPaise, skip };
    }
    // SELLER_TRANSFER, receiving side: counts only from a real coin seller to a normal user.
    const meta = (r.meta as Record<string, unknown> | null) ?? {};
    const senderRaw = meta.sender_id;
    const senderId = /^\d{1,18}$/.test(String(senderRaw ?? ''))
      ? BigInt(String(senderRaw))
      : null;
    const sender = senderId
      ? await tx.user.findUnique({
          where: { id: senderId },
          select: { role: true },
        })
      : null;
    const amountPaise = sellerCoinsToPaise(r.coinAmount, s);
    const skip: CashCardSkip | null =
      sender?.role !== 'seller'
        ? 'not_seller'
        : payer?.role === 'seller'
          ? 'payer_seller'
          : amountPaise <= 0n
            ? 'zero_amount'
            : null;
    return { kind: 'seller', amountPaise, skip };
  }

  /** Credits each paid level. Suspended / deleted people and anyone on the payer's phone get nothing. */
  private async payUpline(
    tx: Tx,
    sourceId: bigint,
    payerId: bigint,
    amountPaise: bigint,
    s: CashCardSettings,
    now: Date,
  ): Promise<{ total: bigint; reason: CashCardSkip }> {
    const upline = await uplineOf(tx, payerId, s.paidLevels);
    if (upline.length === 0) return { total: 0n, reason: 'no_upline' };

    const ids = upline.map((u) => u.ancestorId);
    const [people, samePhone] = await Promise.all([
      tx.user.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          role: true,
          deletedAt: true,
          accountStatus: true,
          isSuspended: true,
        },
      }),
      tx.$queryRaw<{ user_id: bigint }[]>`
        SELECT DISTINCT b.user_id
          FROM auth_devices a
          JOIN auth_devices b
            ON b.device_id = a.device_id OR (a.drm_id IS NOT NULL AND b.drm_id = a.drm_id)
         WHERE a.user_id = ${payerId} AND b.user_id IN (${Prisma.join(ids)})`,
    ]);
    const byId = new Map(people.map((p) => [p.id.toString(), p]));
    const blocked = new Set(samePhone.map((r) => r.user_id.toString()));

    const pay = upline
      .map((u) => ({
        ...u,
        share: levelShare(amountPaise, u.depth, s),
        who: byId.get(u.ancestorId.toString()),
      }))
      .filter(
        (u) =>
          u.share > 0n &&
          u.who &&
          referrerIsActive(u.who) &&
          !blocked.has(u.ancestorId.toString()),
      )
      // Lock wallets in id order, like LedgerService.lockUsers, so two payouts never deadlock.
      .sort((a, b) =>
        a.ancestorId < b.ancestorId ? -1 : a.ancestorId > b.ancestorId ? 1 : 0,
      );

    let total = 0n;
    for (const u of pay) {
      await this.credit(
        tx,
        {
          userId: u.ancestorId,
          amountPaise: u.share,
          kind: 'EARN',
          referenceId: `earn:${sourceId}:${u.depth}`,
          isSeller: u.who!.role === 'seller',
          validDays: s.validDays,
          sourceId,
          level: u.depth,
          otherUserId: payerId,
          meta: { recharge_paise: amountPaise.toString() },
        },
        now,
      );
      total += u.share;
    }
    return { total, reason: 'nobody_eligible' };
  }

  // ---------------------------------------------------------------- expiry

  /** Every 10 minutes: cycles that ran out go to 0 (reads and spends also check first, so this is only the tidy-up). */
  @Cron('*/10 * * * *')
  async expireDue() {
    try {
      await this.runExpirySweep();
    } catch (e) {
      this.logger.warn(`cash card expiry sweep failed: ${String(e)}`);
    }
  }

  async runExpirySweep(now = new Date()): Promise<number> {
    const due = await this.prisma.cashCardWallet.findMany({
      where: { expiresAt: { lte: now } },
      select: { userId: true },
      take: SWEEP_BATCH,
    });
    for (const { userId } of due) {
      await this.prisma
        .$transaction(async (tx) =>
          this.expireIfDue(tx, await this.lockWallet(tx, userId), now),
        )
        .catch((e) =>
          this.logger.warn(`cash card expire(${userId}) failed: ${String(e)}`),
        );
    }
    return due.length;
  }

  /** Hourly: one push about a day before a balance worth redeeming expires. */
  @Cron('25 * * * *')
  async warnExpiring() {
    try {
      await this.runExpiryWarnings();
    } catch (e) {
      this.logger.warn(`cash card expiry warnings failed: ${String(e)}`);
    }
  }

  async runExpiryWarnings(now = new Date()): Promise<number> {
    const s = await this.settings();
    if (!s.enabled) return 0;
    const soon = await this.prisma.cashCardWallet.findMany({
      where: {
        expiresAt: { gt: now, lte: new Date(now.getTime() + DAY_MS) },
        expiryWarnedAt: null,
        balancePaise: { gte: s.redeemMinPaise },
      },
      select: { userId: true, balancePaise: true, expiresAt: true },
      take: SWEEP_BATCH,
    });
    let sent = 0;
    for (const w of soon) {
      const claim = await this.prisma.cashCardWallet.updateMany({
        where: { userId: w.userId, expiryWarnedAt: null },
        data: { expiryWarnedAt: now },
      });
      if (claim.count === 0) continue;
      await this.fcm.sendUserNotification({
        userId: w.userId,
        title: 'Your cash card expires soon',
        body: `${rupees(w.balancePaise)} expires in less than 24 hours. Redeem it for coins or cash it out before then.`,
        data: { type: 'cash_card', outcome: 'expiring' },
      });
      sent++;
    }
    return sent;
  }
}
