import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { FcmService } from '../../common/fcm/fcm.service';
import { LedgerService } from '../wallet/ledger.service';
import { isWholesaleAudience } from '../wallet/coin-seller.rules';
import { referrerIsActive } from '../user/referral.rules';
import { teamCounts } from '../user/referral-tree';
import { type CashCardSettings, rupees } from './cash-card.rules';
import { CashCardService } from './cash-card.service';

type Tx = Prisma.TransactionClient;

export function cashCardError(code: string, message: string, status: 'bad' | 'forbidden' | 'missing' = 'bad'): never {
  const body = { success: false, error: { code, message } };
  if (status === 'forbidden') throw new ForbiddenException(body);
  if (status === 'missing') throw new NotFoundException(body);
  throw new BadRequestException(body);
}

/** request_id from the app: makes a double tap or a retry harmless. */
function requestId(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(s)) cashCardError('VALIDATION_ERROR', 'request_id is missing or invalid');
  return s;
}

/** Two identical requests at the same moment: the loser hits the unique ledger key. */
function isDuplicate(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
}

function paiseOf(raw: unknown, field: string): bigint {
  const s = String(raw ?? '').trim();
  if (!/^\d{1,12}$/.test(s)) cashCardError('VALIDATION_ERROR', `${field} must be a whole number of paise`);
  return BigInt(s);
}

const PERSON_SELECT = { id: true, displayId: true, displayName: true, name: true, avatarUrl: true } as const;
type Person = Prisma.UserGetPayload<{ select: typeof PERSON_SELECT }>;
const person = (u: Person | undefined | null) =>
  u ? { id: Number(u.id), display_id: u.displayId, name: u.displayName ?? u.name ?? u.displayId, avatar_url: u.avatarUrl } : null;

/** History line in plain words (the app may show its own text per `kind`). */
function title(kind: string, level: number | null, coins: bigint | null, other: string | null): string {
  switch (kind) {
    case 'EARN':
      return `Level ${level} team recharge${other ? ` (${other})` : ''}`;
    case 'REDEEM':
      return `Redeemed for ${Number(coins ?? 0n).toLocaleString('en-US')} coins`;
    case 'TO_SELLER':
      return `Cashed out to seller${other ? ` ${other}` : ''}`;
    case 'FROM_USER':
      return `Received from${other ? ` ${other}` : ' a user'}`;
    case 'SETTLE':
      return `Settled by admin for ${Number(coins ?? 0n).toLocaleString('en-US')} coins`;
    case 'EXPIRE':
      return 'Expired (7-day limit)';
    case 'REVERSE':
      return 'Taken back (recharge refunded)';
    case 'ADMIN_ADJUST':
      return 'Adjusted by admin';
    default:
      return kind;
  }
}

@Injectable()
export class CashCardAppService {
  private readonly logger = new Logger(CashCardAppService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cards: CashCardService,
    private readonly ledger: LedgerService,
    private readonly fcm: FcmService,
  ) {}

  private async enabledSettings(): Promise<CashCardSettings> {
    const s = await this.cards.settings();
    if (!s.enabled) cashCardError('CASH_CARD_OFF', 'Cash card is not available right now.', 'forbidden');
    return s;
  }

  /** Wallet as the app sees it; an ended cycle is closed first so the number is never stale. */
  private async freshWallet(userId: bigint) {
    const w = await this.prisma.cashCardWallet.findUnique({ where: { userId } });
    if (w?.expiresAt && w.expiresAt <= new Date()) {
      await this.prisma.$transaction(async (tx) => this.cards.expireIfDue(tx, await this.cards.lockWallet(tx, userId)));
      return this.prisma.cashCardWallet.findUnique({ where: { userId } });
    }
    return w;
  }

  // ---------------------------------------------------------------- reads

  async summary(userId: bigint) {
    const s = await this.cards.settings();
    const [w, me] = await Promise.all([
      this.freshWallet(userId),
      this.prisma.user.findUnique({ where: { id: userId }, select: { role: true } }),
    ]);
    const balance = w?.balancePaise ?? 0n;
    const isSeller = me?.role === 'seller';
    return {
      enabled: s.enabled,
      is_seller: isSeller,
      balance_paise: Number(balance),
      balance_text: rupees(balance),
      expires_at: w?.expiresAt?.toISOString() ?? null,
      server_time: new Date().toISOString(),
      redeem_min_paise: Number(s.redeemMinPaise),
      seller_min_paise: Number(s.sellerMinPaise),
      can_redeem: s.enabled && !isSeller && balance >= s.redeemMinPaise,
      can_cash_out: s.enabled && !isSeller && balance >= s.sellerMinPaise,
      rules: {
        paid_levels: s.paidLevels,
        level1_pct: s.level1Bps / 100,
        other_pct: s.otherBps / 100,
        valid_days: s.validDays,
      },
    };
  }

  /** Newest first. `before` = the last id of the previous page. Optional filters: kind, other user. */
  async history(userId: bigint, q: { before?: string; limit?: string; kind?: string; other_user_id?: string }) {
    const take = Math.min(50, Math.max(1, Number(q.limit) || 20));
    const where: Prisma.CashCardLedgerWhereInput = { userId };
    if (q.before && /^\d{1,18}$/.test(q.before)) where.id = { lt: BigInt(q.before) };
    if (q.kind && /^[A-Z_]{3,16}$/.test(q.kind)) where.kind = q.kind;
    if (q.other_user_id && /^\d{1,18}$/.test(q.other_user_id)) where.otherUserId = BigInt(q.other_user_id);
    const rows = await this.prisma.cashCardLedger.findMany({ where, orderBy: { id: 'desc' }, take: take + 1 });
    const page = rows.slice(0, take);
    const others = await this.prisma.user.findMany({
      where: { id: { in: [...new Set(page.map((r) => r.otherUserId).filter((x): x is bigint => x != null))] } },
      select: PERSON_SELECT,
    });
    const byId = new Map(others.map((u) => [u.id.toString(), u]));
    return {
      items: page.map((r) => {
        const other = r.otherUserId != null ? byId.get(r.otherUserId.toString()) : undefined;
        return {
          id: r.id.toString(),
          kind: r.kind,
          title: title(r.kind, r.level, r.coins, other ? (other.displayName ?? other.name ?? other.displayId) : null),
          amount_paise: Number(r.amountPaise),
          balance_after_paise: Number(r.balanceAfter),
          level: r.level,
          coins: r.coins != null ? Number(r.coins) : null,
          other_user: person(other),
          reason: r.kind === 'ADMIN_ADJUST' ? r.reason : null,
          created_at: r.createdAt.toISOString(),
        };
      }),
      next_before: rows.length > take ? page[page.length - 1].id.toString() : null,
    };
  }

  /** People per level below me, what the team has earned me, and my direct invites (paged). */
  async team(userId: bigint, q: { page?: string }) {
    const s = await this.cards.settings();
    const pageNo = Math.max(1, Number(q.page) || 1);
    const take = 20;
    const [counts, earned, direct, directTotal] = await Promise.all([
      teamCounts(this.prisma, userId, s.paidLevels),
      this.prisma.cashCardLedger.aggregate({ where: { userId, kind: 'EARN' }, _sum: { amountPaise: true } }),
      this.prisma.referralLink.findMany({
        where: { parentId: userId },
        orderBy: { createdAt: 'desc' },
        skip: (pageNo - 1) * take,
        take,
      }),
      this.prisma.referralLink.count({ where: { parentId: userId } }),
    ]);
    const people = await this.prisma.user.findMany({
      where: { id: { in: direct.map((d) => d.userId) } },
      select: PERSON_SELECT,
    });
    const byId = new Map(people.map((u) => [u.id.toString(), u]));
    return {
      levels: Object.entries(counts).map(([level, count]) => ({ level: Number(level), count })),
      total_people: Object.values(counts).reduce((a, b) => a + b, 0),
      total_earned_paise: Number(earned._sum.amountPaise ?? 0n),
      direct: direct.map((d) => ({ ...person(byId.get(d.userId.toString())), joined_at: d.createdAt.toISOString() })),
      direct_total: directTotal,
      page: pageNo,
      has_more: pageNo * take < directTotal,
    };
  }

  /** Normal coin packages the card can buy now (INR, at least the redeem minimum, at most the balance). */
  async redeemPackages(userId: bigint) {
    const s = await this.cards.settings();
    const w = await this.freshWallet(userId);
    const balance = w?.balancePaise ?? 0n;
    const pkgs = await this.retailPackages();
    return {
      balance_paise: Number(balance),
      redeem_min_paise: Number(s.redeemMinPaise),
      packages: pkgs.map((p) => ({
        id: Number(p.id),
        coins: p.coins,
        price_paise: Number(p.pricePaise),
        affordable: p.pricePaise >= s.redeemMinPaise && p.pricePaise <= balance,
      })).filter((p) => p.price_paise >= Number(s.redeemMinPaise)),
    };
  }

  private async retailPackages() {
    const rows = await this.prisma.coinPackage.findMany({
      where: { isActive: true, currency: 'INR' },
      orderBy: [{ price: 'asc' }, { id: 'asc' }],
    });
    return rows
      .filter((p) => !isWholesaleAudience(p.audience))
      .map((p) => ({ ...p, pricePaise: BigInt(p.price.mul(100).toFixed(0)) }));
  }

  /** Seller lookup by ID for the cash-out screen (the list comes from GET /wallet/coin-sellers). */
  async findSeller(viewerId: bigint, displayId: string) {
    const id = String(displayId ?? '').trim();
    if (!id) cashCardError('VALIDATION_ERROR', 'Enter the seller ID');
    const u = await this.prisma.user.findFirst({
      where: { OR: [{ displayId: id }, ...(/^\d{1,18}$/.test(id) ? [{ id: BigInt(id) }] : [])] },
      select: { ...PERSON_SELECT, role: true, deletedAt: true, accountStatus: true, isSuspended: true },
    });
    if (!u || u.role !== 'seller' || !referrerIsActive(u) || u.id === viewerId) {
      cashCardError('SELLER_NOT_FOUND', 'No coin seller has this ID. Check the ID and try again.', 'missing');
    }
    return { seller: person(u) };
  }

  // ---------------------------------------------------------------- spending

  /** Takes money off a locked wallet (closing an ended cycle first). */
  private async debit(
    tx: Tx,
    p: {
      userId: bigint;
      amountPaise: bigint;
      kind: 'REDEEM' | 'TO_SELLER';
      referenceId: string;
      otherUserId?: bigint;
      coins?: bigint;
      packageId?: bigint;
      meta?: Prisma.InputJsonValue;
    },
  ) {
    let w = await this.cards.lockWallet(tx, p.userId);
    w = await this.cards.expireIfDue(tx, w);
    if (w.balance_paise < p.amountPaise) {
      cashCardError('INSUFFICIENT_BALANCE', `Your cash card has only ${rupees(w.balance_paise)}.`);
    }
    const balance = w.balance_paise - p.amountPaise;
    await tx.cashCardWallet.update({
      where: { userId: p.userId },
      // Spent to 0: the cycle is over, the next card starts a new 7 days.
      data: { balancePaise: balance, ...(balance === 0n ? { expiresAt: null, expiryWarnedAt: null } : {}) },
    });
    await tx.cashCardLedger.create({
      data: {
        userId: p.userId,
        kind: p.kind,
        amountPaise: -p.amountPaise,
        balanceAfter: balance,
        referenceId: p.referenceId,
        otherUserId: p.otherUserId ?? null,
        coins: p.coins ?? null,
        packageId: p.packageId ?? null,
        meta: p.meta,
      },
    });
    return balance;
  }

  private async replayed(userId: bigint, referenceId: string) {
    return this.prisma.cashCardLedger.findUnique({ where: { userId_referenceId: { userId, referenceId } } });
  }

  private async assertNormalUser(userId: bigint) {
    const me = await this.prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
    if (me?.role === 'seller') {
      cashCardError('NOT_FOR_SELLERS', 'Coin sellers settle their cash cards with the admin.', 'forbidden');
    }
  }

  /** Card → coins: buys one normal coin package with the card. Never counts as a recharge. */
  async redeem(userId: bigint, body: { package_id?: unknown; request_id?: unknown }) {
    const s = await this.enabledSettings();
    const reqId = requestId(body.request_id);
    const ref = `redeem:${reqId}`;
    const prior = await this.replayed(userId, ref);
    if (prior) return this.redeemResult(userId, prior.coins ?? 0n, prior.balanceAfter);
    await this.assertNormalUser(userId);

    const pkgId = String(body.package_id ?? '');
    const pkg = /^\d{1,18}$/.test(pkgId) ? (await this.retailPackages()).find((p) => p.id === BigInt(pkgId)) : undefined;
    if (!pkg) cashCardError('PACKAGE_NOT_FOUND', 'This coin package is not available. Pick another one.');
    if (pkg.pricePaise < s.redeemMinPaise) {
      cashCardError('BELOW_MINIMUM', `Redeem works from ${rupees(s.redeemMinPaise)}. Pick a bigger package.`);
    }

    let balance: bigint;
    try {
     balance = await this.prisma.$transaction(async (tx) => {
      const after = await this.debit(tx, {
        userId,
        amountPaise: pkg.pricePaise,
        kind: 'REDEEM',
        referenceId: ref,
        coins: BigInt(pkg.coins),
        packageId: pkg.id,
      });
      await this.ledger.creditCoins(
        tx,
        userId,
        pkg.coins,
        'CASH_CARD_REDEEM',
        'Cash card redeemed',
        `cash_card_redeem_${reqId}`,
        null,
        { source: 'cash_card', currency: 'coins', package_id: Number(pkg.id), price_paise: Number(pkg.pricePaise) },
      );
      return after;
     });
    } catch (e) {
      const again = isDuplicate(e) ? await this.replayed(userId, ref) : null;
      if (again) return this.redeemResult(userId, again.coins ?? 0n, again.balanceAfter);
      throw e;
    }
    return this.redeemResult(userId, BigInt(pkg.coins), balance);
  }

  private async redeemResult(userId: bigint, coins: bigint, balance: bigint) {
    const u = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { walletBalance: true } });
    return { coins_added: Number(coins), wallet_balance: Number(u.walletBalance), balance_paise: Number(balance) };
  }

  /** Card → a coin seller, who pays the user outside the app. Cannot be undone. */
  async cashOut(userId: bigint, body: { seller_id?: unknown; amount_paise?: unknown; request_id?: unknown }) {
    const s = await this.enabledSettings();
    const reqId = requestId(body.request_id);
    const ref = `cashout:${reqId}`;
    const prior = await this.replayed(userId, ref);
    if (prior) return { sent_paise: Number(-prior.amountPaise), balance_paise: Number(prior.balanceAfter), seller_id: Number(prior.otherUserId) };
    await this.assertNormalUser(userId);

    const amount = paiseOf(body.amount_paise, 'amount_paise');
    if (amount < s.sellerMinPaise) {
      cashCardError('BELOW_MINIMUM', `Cash out works from ${rupees(s.sellerMinPaise)}.`);
    }
    const sellerRaw = String(body.seller_id ?? '');
    if (!/^\d{1,18}$/.test(sellerRaw)) cashCardError('VALIDATION_ERROR', 'Pick a seller');
    const sellerId = BigInt(sellerRaw);
    if (sellerId === userId) cashCardError('SELLER_NOT_FOUND', 'You cannot send to yourself.');
    const seller = await this.prisma.user.findUnique({
      where: { id: sellerId },
      select: { ...PERSON_SELECT, role: true, deletedAt: true, accountStatus: true, isSuspended: true },
    });
    if (!seller || seller.role !== 'seller' || !referrerIsActive(seller)) {
      cashCardError('SELLER_NOT_FOUND', 'This coin seller is not available. Pick another one.');
    }

    let balance: bigint;
    try {
     balance = await this.prisma.$transaction(async (tx) => {
      // Lock both wallets in id order (same rule as every other two-wallet move).
      const [first, second] = userId < sellerId ? [userId, sellerId] : [sellerId, userId];
      await this.cards.lockWallet(tx, first);
      await this.cards.lockWallet(tx, second);
      const after = await this.debit(tx, { userId, amountPaise: amount, kind: 'TO_SELLER', referenceId: ref, otherUserId: sellerId });
      await this.cards.credit(tx, {
        userId: sellerId,
        amountPaise: amount,
        kind: 'FROM_USER',
        referenceId: `cashout:${userId}:${reqId}`,
        isSeller: true,
        validDays: s.validDays,
        otherUserId: userId,
      });
      return after;
     });
    } catch (e) {
      const again = isDuplicate(e) ? await this.replayed(userId, ref) : null;
      if (again) return { sent_paise: Number(-again.amountPaise), balance_paise: Number(again.balanceAfter), seller_id: Number(again.otherUserId) };
      throw e;
    }

    const me = await this.prisma.user.findUnique({ where: { id: userId }, select: PERSON_SELECT });
    void this.fcm
      .sendUserNotification({
        userId: sellerId,
        title: 'Cash card received',
        body: `${me?.displayName ?? me?.name ?? 'A user'} (ID ${me?.displayId ?? userId}) sent you ${rupees(amount)} cash card.`,
        data: { type: 'cash_card', outcome: 'received' },
      })
      .catch(() => undefined);
    return { sent_paise: Number(amount), balance_paise: Number(balance), seller_id: Number(sellerId) };
  }

  // ---------------------------------------------------------------- seller side

  async sellerSummary(userId: bigint) {
    const me = await this.prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
    if (me?.role !== 'seller') cashCardError('NOT_A_SELLER', 'Only coin sellers have this page.', 'forbidden');
    const [w, received, settled, senders] = await Promise.all([
      this.prisma.cashCardWallet.findUnique({ where: { userId } }),
      this.prisma.cashCardLedger.aggregate({ where: { userId, kind: 'FROM_USER' }, _sum: { amountPaise: true }, _count: true }),
      this.prisma.cashCardLedger.aggregate({ where: { userId, kind: 'SETTLE' }, _sum: { amountPaise: true, coins: true } }),
      this.prisma.cashCardLedger.groupBy({ by: ['otherUserId'], where: { userId, kind: 'FROM_USER' } }),
    ]);
    return {
      balance_paise: Number(w?.balancePaise ?? 0n),
      balance_text: rupees(w?.balancePaise ?? 0n),
      received_paise: Number(received._sum.amountPaise ?? 0n),
      received_count: received._count,
      senders: senders.length,
      settled_paise: Number(-(settled._sum.amountPaise ?? 0n)),
      settled_coins: Number(settled._sum.coins ?? 0n),
    };
  }
}
