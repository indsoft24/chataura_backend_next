import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { FcmService } from '../../common/fcm/fcm.service';
import { clearAdminSettingsCache } from '../../common/cache/admin-settings-cache';
import { TIER_RANK, rankOf } from '../../common/admin-tier';
import type { AuthUser } from '../../common/decorators/current-user.decorator';
import { LedgerService } from '../wallet/ledger.service';
import { referrerIsActive } from '../user/referral.rules';
import {
  REFERRAL_TREE_DEPTH,
  teamCounts,
  uplineOf,
} from '../user/referral-tree';
import {
  CASH_CARD_KEYS,
  cashCardSettings,
  cashCardSettingsForApi,
  rupees,
} from './cash-card.rules';
import { CashCardService } from './cash-card.service';
import { cashCardError } from './cash-card.errors';

const DAY_MS = 86_400_000;
const IST_MS = 330 * 60_000;
const KINDS = [
  'EARN',
  'REDEEM',
  'TO_SELLER',
  'FROM_USER',
  'SETTLE',
  'EXPIRE',
  'REVERSE',
  'ADMIN_ADJUST',
] as const;

const USER_SELECT = {
  id: true,
  displayId: true,
  displayName: true,
  name: true,
  email: true,
  avatarUrl: true,
  role: true,
  isSuspended: true,
  accountStatus: true,
  deletedAt: true,
  createdAt: true,
} as const;
type UserRow = Prisma.UserGetPayload<{ select: typeof USER_SELECT }>;

const person = (u: UserRow | undefined | null) =>
  u
    ? {
        id: Number(u.id),
        display_id: u.displayId,
        name: u.displayName ?? u.name ?? u.displayId,
        email: u.email,
        avatar_url: u.avatarUrl,
        role: u.role,
        active: referrerIsActive(u),
      }
    : null;

function requestId(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(s))
    cashCardError('VALIDATION_ERROR', 'request_id is missing or invalid');
  return s;
}

function reasonOf(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (s.length < 5)
    cashCardError(
      'REASON_REQUIRED',
      'Write a reason (at least 5 characters). It is kept in the history.',
    );
  return s.slice(0, 500);
}

function paise(raw: unknown, field: string, signed = false): bigint {
  const s = String(raw ?? '').trim();
  if (!(signed ? /^-?\d{1,12}$/ : /^\d{1,12}$/).test(s))
    cashCardError(
      'VALIDATION_ERROR',
      `${field} must be a whole number of paise`,
    );
  return BigInt(s);
}

function idOf(raw: unknown, field: string): bigint {
  const s = String(raw ?? '').trim();
  if (!/^\d{1,18}$/.test(s))
    cashCardError('VALIDATION_ERROR', `${field} is invalid`);
  return BigInt(s);
}

const csvCell = (v: unknown) => {
  const s = v == null ? '' : String(v);
  // Leading = + - @ would run as a formula in Excel.
  const safe = /^[=+\-@]/.test(s) && !/^-?\d/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/**
 * Admin side of the referral cash card: settings, dashboard + alerts, lookups, and the three
 * fixes (reverse a refunded recharge, manual adjust, settle a seller). Every fix can be previewed
 * first (`preview: true`), needs a reason, and writes the admin id + reason into the ledger.
 */
@Injectable()
export class CashCardAdminService {
  private readonly logger = new Logger(CashCardAdminService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cards: CashCardService,
    private readonly ledger: LedgerService,
    private readonly fcm: FcmService,
  ) {}

  private isSuper(actor: AuthUser) {
    return rankOf(actor.role, actor.staffBadgeType) >= TIER_RANK.superadmin;
  }

  /** Big amounts need the superadmin (limit = cash_card_admin_big_inr). */
  private async checkBig(actor: AuthUser, amount: bigint) {
    const s = await this.cards.settings();
    const abs = amount < 0n ? -amount : amount;
    if (abs > s.adminBigPaise && !this.isSuper(actor)) {
      cashCardError(
        'NEEDS_SUPERADMIN',
        `Above ${rupees(s.adminBigPaise)} only the superadmin can do this.`,
        'forbidden',
      );
    }
  }

  private async users(ids: (bigint | null | undefined)[]) {
    const list = [
      ...new Set(ids.filter((x): x is bigint => x != null).map(String)),
    ].map(BigInt);
    const rows = list.length
      ? await this.prisma.user.findMany({
          where: { id: { in: list } },
          select: USER_SELECT,
        })
      : [];
    return new Map(rows.map((u) => [u.id.toString(), u]));
  }

  /** Balance as it really stands: a cycle whose time is up counts as 0 even before the sweep runs. */
  private effective(
    w: { balancePaise: bigint; expiresAt: Date | null } | null,
    now = new Date(),
  ) {
    if (!w) return 0n;
    return w.expiresAt && w.expiresAt <= now ? 0n : w.balancePaise;
  }

  // ---------------------------------------------------------------- settings

  async getSettings() {
    const row = await this.prisma.adminSetting.findUnique({
      where: { id: 1 },
      select: { extraSettings: true },
    });
    const log = await this.prisma.cashCardSettingsLog.findMany({
      orderBy: { id: 'desc' },
      take: 20,
    });
    const admins = await this.users(log.map((l) => l.adminId));
    return {
      data: {
        settings: cashCardSettingsForApi(cashCardSettings(row?.extraSettings)),
        log: log.map((l) => ({
          id: l.id.toString(),
          admin: person(admins.get(l.adminId.toString())),
          before: l.before,
          after: l.after,
          created_at: l.createdAt.toISOString(),
        })),
      },
    };
  }

  async updateSettings(
    actor: AuthUser,
    body: { settings?: Record<string, unknown> },
  ) {
    const input = body?.settings;
    if (!input || typeof input !== 'object')
      cashCardError('VALIDATION_ERROR', 'settings is required');
    const current = await this.prisma.adminSetting.findUnique({
      where: { id: 1 },
    });
    const extra = {
      ...((current?.extraSettings as Record<string, unknown>) ?? {}),
    };
    const before = cashCardSettingsForApi(cashCardSettings(extra));

    for (const key of Object.values(CASH_CARD_KEYS)) {
      if (input[key] !== undefined) extra[key] = input[key];
    }
    const startRaw = extra[CASH_CARD_KEYS.startAt];
    if (
      startRaw != null &&
      startRaw !== '' &&
      Number.isNaN(new Date(String(startRaw)).getTime())
    ) {
      cashCardError('VALIDATION_ERROR', 'Start date is not a valid date');
    }
    const next = cashCardSettings(extra);
    // The start date decides which accounts ever join the tree: it may change only while the switch is off.
    const startChanged =
      (before[CASH_CARD_KEYS.startAt] ?? null) !==
      (next.startAt?.toISOString() ?? null);
    if (startChanged && before[CASH_CARD_KEYS.enabled]) {
      cashCardError(
        'START_LOCKED',
        'Turn the cash card off before changing the start date.',
      );
    }
    if (next.enabled && !next.startAt) {
      cashCardError(
        'START_REQUIRED',
        'Set the start date before turning the cash card on.',
      );
    }
    if (
      next.level1Bps + next.otherBps * Math.max(0, next.paidLevels - 1) >
      2_000
    ) {
      cashCardError(
        'TOO_HIGH',
        'All levels together would pay more than 20% of a recharge.',
      );
    }
    const after = cashCardSettingsForApi(next);
    Object.assign(extra, after);
    await this.prisma.$transaction([
      this.prisma.adminSetting.upsert({
        where: { id: 1 },
        create: { id: 1, extraSettings: extra as Prisma.InputJsonValue },
        update: { extraSettings: extra as Prisma.InputJsonValue },
      }),
      this.prisma.cashCardSettingsLog.create({
        data: {
          adminId: actor.id,
          before: before as Prisma.InputJsonValue,
          after: after as Prisma.InputJsonValue,
        },
      }),
    ]);
    clearAdminSettingsCache();
    this.logger.log(
      `cash card settings changed by admin ${actor.id}: ${JSON.stringify(after)}`,
    );
    return this.getSettings();
  }

  // ---------------------------------------------------------------- dashboard

  async dashboard() {
    const now = new Date();
    const todayStart = new Date(
      Math.floor((now.getTime() + IST_MS) / DAY_MS) * DAY_MS - IST_MS,
    );
    const windows = {
      today: todayStart,
      d7: new Date(now.getTime() - 7 * DAY_MS),
      d30: new Date(now.getTime() - 30 * DAY_MS),
    };
    const totals: Record<string, Record<string, number>> = {};
    for (const [name, since] of Object.entries(windows)) {
      const rows = await this.prisma.cashCardLedger.groupBy({
        by: ['kind'],
        where: { createdAt: { gte: since } },
        _sum: { amountPaise: true },
      });
      totals[name] = Object.fromEntries(KINDS.map((k) => [k, 0]));
      for (const r of rows)
        totals[name][r.kind] = Math.abs(Number(r._sum.amountPaise ?? 0n));
    }

    const [held] = await this.prisma.$queryRaw<
      {
        users: bigint;
        sellers: bigint;
        user_wallets: bigint;
        seller_wallets: bigint;
        expiring: bigint;
      }[]
    >`
      SELECT COALESCE(SUM(w.balance_paise) FILTER (WHERE u.role <> 'seller'), 0)::bigint AS users,
             COALESCE(SUM(w.balance_paise) FILTER (WHERE u.role = 'seller'), 0)::bigint AS sellers,
             COUNT(*) FILTER (WHERE u.role <> 'seller' AND w.balance_paise > 0) AS user_wallets,
             COUNT(*) FILTER (WHERE u.role = 'seller' AND w.balance_paise > 0) AS seller_wallets,
             COALESCE(SUM(w.balance_paise) FILTER (WHERE w.expires_at <= ${new Date(now.getTime() + DAY_MS)}), 0)::bigint AS expiring
        FROM cash_card_wallets w JOIN users u ON u.id = w.user_id`;

    const cursor = await this.prisma.cashCardCursor.findUnique({
      where: { id: 1 },
    });
    const [{ max }] = await this.prisma.$queryRaw<
      { max: bigint | null }[]
    >`SELECT MAX(id) AS max FROM coin_transactions`;
    const s = await this.cards.settings();

    return {
      data: {
        settings: {
          enabled: s.enabled,
          start_at: s.startAt?.toISOString() ?? null,
        },
        totals,
        held: {
          users_paise: Number(held?.users ?? 0n),
          sellers_paise: Number(held?.sellers ?? 0n),
          user_wallets: Number(held?.user_wallets ?? 0n),
          seller_wallets: Number(held?.seller_wallets ?? 0n),
          expiring_24h_paise: Number(held?.expiring ?? 0n),
        },
        worker: cursor
          ? {
              last_tx_id: cursor.lastTxId.toString(),
              behind: Number((max ?? 0n) - cursor.lastTxId),
              updated_at: cursor.updatedAt.toISOString(),
            }
          : null,
        alerts: await this.alerts(),
      },
    };
  }

  /** Things the admin should look at: refunded recharges still paid, shortfalls, broken balances. */
  private async alerts() {
    const refunded = await this.prisma.$queryRaw<
      {
        id: bigint;
        coin_transaction_id: bigint;
        payer_id: bigint;
        amount_paise: bigint;
        paid_paise: bigint;
        payment_id: string;
        created_at: Date;
      }[]
    >`
      SELECT s.id, s.coin_transaction_id, s.payer_id, s.amount_paise, s.paid_paise, t.reference_id AS payment_id, s.created_at
        FROM cash_card_sources s
        JOIN coin_transactions t ON t.id = s.coin_transaction_id
        JOIN coin_purchase_transactions p ON p.razorpay_payment_id = t.reference_id AND p.user_id = t.user_id
       WHERE s.status = 'paid' AND s.kind = 'razorpay' AND p.gateway_status = 'refunded'
       ORDER BY s.id DESC LIMIT 50`;
    const shortfalls = await this.prisma.cashCardSource.findMany({
      where: { status: 'reversed', shortfallPaise: { gt: 0n } },
      orderBy: { updatedAt: 'desc' },
      take: 50,
    });
    const [broken] = await this.prisma.$queryRaw<{ n: bigint }[]>`
      SELECT COUNT(*) AS n FROM cash_card_wallets w
        LEFT JOIN (SELECT user_id, SUM(amount_paise) AS s FROM cash_card_ledger GROUP BY user_id) l USING (user_id)
       WHERE w.balance_paise <> COALESCE(l.s, 0)`;
    const people = await this.users([
      ...refunded.map((r) => r.payer_id),
      ...shortfalls.map((r) => r.payerId),
    ]);
    return {
      refunded: refunded.map((r) => ({
        source_id: r.id.toString(),
        coin_transaction_id: r.coin_transaction_id.toString(),
        payment_id: r.payment_id,
        payer: person(people.get(r.payer_id.toString())),
        amount_paise: Number(r.amount_paise),
        paid_paise: Number(r.paid_paise),
        created_at: r.created_at.toISOString(),
      })),
      shortfalls: shortfalls.map((r) => ({
        source_id: r.id.toString(),
        payer: person(people.get(r.payerId.toString())),
        paid_paise: Number(r.paidPaise),
        shortfall_paise: Number(r.shortfallPaise),
        reversed_at: r.updatedAt.toISOString(),
      })),
      broken_wallets: Number(broken?.n ?? 0n),
    };
  }

  // ---------------------------------------------------------------- lookups

  private async findUser(q: string) {
    const term = String(q ?? '').trim();
    if (!term)
      cashCardError('VALIDATION_ERROR', 'Enter a user ID, display ID or email');
    const u = await this.prisma.user.findFirst({
      where: {
        OR: [
          { displayId: term },
          ...(/^\d{1,18}$/.test(term) ? [{ id: BigInt(term) }] : []),
          ...(term.includes('@')
            ? [{ email: { equals: term, mode: 'insensitive' as const } }]
            : []),
        ],
      },
      select: USER_SELECT,
    });
    if (!u)
      cashCardError(
        'USER_NOT_FOUND',
        'No user matches this ID or email.',
        'missing',
      );
    return u;
  }

  async user(q: string) {
    const u = await this.findUser(q);
    const s = await this.cards.settings();
    const [w, sums, upline, team, link] = await Promise.all([
      this.prisma.cashCardWallet.findUnique({ where: { userId: u.id } }),
      this.prisma.cashCardLedger.groupBy({
        by: ['kind'],
        where: { userId: u.id },
        _sum: { amountPaise: true },
      }),
      uplineOf(this.prisma, u.id, REFERRAL_TREE_DEPTH),
      teamCounts(this.prisma, u.id, REFERRAL_TREE_DEPTH),
      this.prisma.referralLink.findUnique({ where: { userId: u.id } }),
    ]);
    const people = await this.users(upline.map((a) => a.ancestorId));
    return {
      data: {
        user: { ...person(u), created_at: u.createdAt.toISOString() },
        in_tree: !!link,
        joined_tree_at: link?.createdAt.toISOString() ?? null,
        wallet: {
          balance_paise: Number(this.effective(w)),
          stored_paise: Number(w?.balancePaise ?? 0n),
          expires_at: w?.expiresAt?.toISOString() ?? null,
          expired_not_cleared:
            !!w?.expiresAt && w.expiresAt <= new Date() && w.balancePaise > 0n,
        },
        totals: Object.fromEntries(
          KINDS.map((k) => [
            k,
            Math.abs(
              Number(sums.find((x) => x.kind === k)?._sum.amountPaise ?? 0n),
            ),
          ]),
        ),
        upline: upline.map((a) => ({
          level: a.depth,
          paid: a.depth <= s.paidLevels,
          user: person(people.get(a.ancestorId.toString())),
        })),
        team: Object.entries(team).map(([level, count]) => ({
          level: Number(level),
          count,
          paid: Number(level) <= s.paidLevels,
        })),
      },
    };
  }

  /**
   * One level of the referral tree: the people `parent` invited, each with their own team size,
   * their own cash card money, and what `root` (the user being viewed) earned from that whole branch.
   */
  async teamChildren(q: Record<string, string | undefined>) {
    const idOf = (v?: string) => (v && /^\d{1,18}$/.test(v) ? BigInt(v) : null);
    const parent = idOf(q.parent);
    if (!parent) cashCardError('VALIDATION_ERROR', 'Missing parent user');
    const root = idOf(q.root) ?? parent;
    const page = Math.max(1, Math.floor(Number(q.page) || 1));
    const PAGE = 50;
    const [links, total] = await Promise.all([
      this.prisma.referralLink.findMany({
        where: { parentId: parent },
        orderBy: [{ createdAt: 'asc' }, { userId: 'asc' }],
        skip: (page - 1) * PAGE,
        take: PAGE,
      }),
      this.prisma.referralLink.count({ where: { parentId: parent } }),
    ]);
    const ids = links.map((l) => l.userId);
    if (!ids.length)
      return { data: { items: [], total, page, has_more: false } };
    const [people, teams, directs, earned, wallets, fromBranch] =
      await Promise.all([
        this.users(ids),
        this.prisma.referralAncestor.groupBy({
          by: ['ancestorId'],
          where: { ancestorId: { in: ids } },
          _count: { _all: true },
        }),
        this.prisma.referralLink.groupBy({
          by: ['parentId'],
          where: { parentId: { in: ids } },
          _count: { _all: true },
        }),
        this.prisma.cashCardLedger.groupBy({
          by: ['userId'],
          where: { userId: { in: ids }, kind: 'EARN' },
          _sum: { amountPaise: true },
        }),
        this.prisma.cashCardWallet.findMany({ where: { userId: { in: ids } } }),
        this.prisma.$queryRaw<{ child: bigint; paise: bigint }[]>`
          SELECT c.id AS child, COALESCE(SUM(l.amount_paise), 0)::bigint AS paise
            FROM unnest(${ids}::bigint[]) AS c(id)
            JOIN cash_card_ledger l
              ON l.user_id = ${root} AND l.kind = 'EARN'
             AND (l.other_user_id = c.id
                  OR l.other_user_id IN (SELECT a.user_id FROM referral_ancestors a WHERE a.ancestor_id = c.id))
           GROUP BY c.id`,
      ]);
    const key = (x: bigint) => x.toString();
    const teamBy = new Map(teams.map((r) => [key(r.ancestorId), r._count._all]));
    const directBy = new Map(directs.map((r) => [key(r.parentId), r._count._all]));
    const earnedBy = new Map(earned.map((r) => [key(r.userId), Number(r._sum.amountPaise ?? 0n)]));
    const walletBy = new Map(wallets.map((w) => [key(w.userId), w]));
    const branchBy = new Map(fromBranch.map((r) => [key(r.child), Number(r.paise)]));
    return {
      data: {
        items: links.map((l) => {
          const k = key(l.userId);
          return {
            user: person(people.get(k)),
            joined_at: l.createdAt.toISOString(),
            direct_count: directBy.get(k) ?? 0,
            team_count: teamBy.get(k) ?? 0,
            earned_paise: earnedBy.get(k) ?? 0,
            balance_paise: Number(this.effective(walletBy.get(k) ?? null)),
            root_earned_paise: branchBy.get(k) ?? 0,
          };
        }),
        total,
        page,
        has_more: page * PAGE < total,
      },
    };
  }

  private ledgerWhere(
    q: Record<string, string | undefined>,
  ): Prisma.CashCardLedgerWhereInput {
    const where: Prisma.CashCardLedgerWhereInput = {};
    if (q.user_id && /^\d{1,18}$/.test(q.user_id))
      where.userId = BigInt(q.user_id);
    if (q.other_user_id && /^\d{1,18}$/.test(q.other_user_id))
      where.otherUserId = BigInt(q.other_user_id);
    if (q.source_id && /^\d{1,18}$/.test(q.source_id))
      where.sourceId = BigInt(q.source_id);
    if (q.kind && (KINDS as readonly string[]).includes(q.kind))
      where.kind = q.kind;
    if (q.admin_only === 'true') where.adminId = { not: null };
    const from = q.from ? new Date(q.from) : null;
    const to = q.to ? new Date(q.to) : null;
    if (
      (from && !Number.isNaN(from.getTime())) ||
      (to && !Number.isNaN(to.getTime()))
    ) {
      where.createdAt = {
        ...(from && !Number.isNaN(from.getTime()) ? { gte: from } : {}),
        ...(to && !Number.isNaN(to.getTime()) ? { lt: to } : {}),
      };
    }
    return where;
  }

  private async ledgerRows(rows: Prisma.CashCardLedgerGetPayload<object>[]) {
    const people = await this.users(
      rows.flatMap((r) => [r.userId, r.otherUserId, r.adminId]),
    );
    return rows.map((r) => ({
      id: r.id.toString(),
      kind: r.kind,
      user: person(people.get(r.userId.toString())),
      amount_paise: Number(r.amountPaise),
      balance_after_paise: Number(r.balanceAfter),
      level: r.level,
      coins: r.coins != null ? Number(r.coins) : null,
      source_id: r.sourceId?.toString() ?? null,
      other_user:
        r.otherUserId != null
          ? person(people.get(r.otherUserId.toString()))
          : null,
      admin:
        r.adminId != null ? person(people.get(r.adminId.toString())) : null,
      reason: r.reason,
      reference_id: r.referenceId,
      created_at: r.createdAt.toISOString(),
    }));
  }

  async ledgerList(q: Record<string, string | undefined>) {
    const page = Math.max(1, Number(q.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(q.limit) || 25));
    const where = this.ledgerWhere(q);
    const [rows, total] = await Promise.all([
      this.prisma.cashCardLedger.findMany({
        where,
        orderBy: { id: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.cashCardLedger.count({ where }),
    ]);
    return {
      data: {
        items: await this.ledgerRows(rows),
        total,
        page,
        limit,
        total_pages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  /** CSV of the filtered ledger (newest first, at most 20,000 rows). Amounts in rupees. */
  async ledgerCsv(q: Record<string, string | undefined>) {
    const rows = await this.prisma.cashCardLedger.findMany({
      where: this.ledgerWhere(q),
      orderBy: { id: 'desc' },
      take: 20_000,
    });
    const items = await this.ledgerRows(rows);
    const head = [
      'id',
      'time',
      'kind',
      'user_id',
      'display_id',
      'name',
      'amount_inr',
      'balance_after_inr',
      'level',
      'coins',
      'other_user',
      'admin',
      'reason',
      'source_id',
    ];
    const lines = items.map((r) =>
      [
        r.id,
        r.created_at,
        r.kind,
        r.user?.id,
        r.user?.display_id,
        r.user?.name,
        (r.amount_paise / 100).toFixed(2),
        (r.balance_after_paise / 100).toFixed(2),
        r.level,
        r.coins,
        r.other_user ? `${r.other_user.name} (${r.other_user.display_id})` : '',
        r.admin ? `${r.admin.name} (${r.admin.display_id})` : '',
        r.reason,
        r.source_id,
      ]
        .map(csvCell)
        .join(','),
    );
    return {
      data: {
        csv: [head.join(','), ...lines].join('\n'),
        rows: items.length,
        capped: items.length === 20_000,
      },
    };
  }

  /** One recharge: by coin transaction id, Razorpay payment id / transfer reference, or source id. */
  async source(q: string) {
    const term = String(q ?? '').trim();
    if (!term)
      cashCardError('VALIDATION_ERROR', 'Enter a payment id or transaction id');
    // "src:<id>" = a cash card source id (what the history rows show as "recharge #").
    const srcId = /^src:(\d{1,18})$/.exec(term)?.[1];
    const bySource = srcId
      ? await this.prisma.cashCardSource.findUnique({
          where: { id: BigInt(srcId) },
          select: { coinTransactionId: true },
        })
      : null;
    const tx = await this.prisma.coinTransaction.findFirst({
      where: {
        OR: bySource
          ? [{ id: bySource.coinTransactionId }]
          : [
              { referenceId: term },
              ...(/^\d{1,18}$/.test(term) ? [{ id: BigInt(term) }] : []),
            ],
        type: { in: ['RECHARGE', 'SELLER_TRANSFER'] },
      },
      orderBy: { id: 'desc' },
    });
    if (!tx) cashCardError('NOT_FOUND', 'No recharge has this id.', 'missing');
    const src = await this.prisma.cashCardSource.findUnique({
      where: { coinTransactionId: tx.id },
    });
    const rows = src
      ? await this.prisma.cashCardLedger.findMany({
          where: { sourceId: src.id },
          orderBy: [{ level: 'asc' }, { id: 'asc' }],
        })
      : [];
    const payer = await this.users([tx.userId]);
    return {
      data: {
        transaction: {
          id: tx.id.toString(),
          type: tx.type,
          coins: Number(tx.coinAmount),
          reference_id: tx.referenceId,
          created_at: tx.createdAt.toISOString(),
          payer: person(payer.get(tx.userId.toString())),
        },
        source: src
          ? {
              id: src.id.toString(),
              kind: src.kind,
              status: src.status,
              skip_reason: src.skipReason,
              amount_paise: Number(src.amountPaise),
              paid_paise: Number(src.paidPaise),
              shortfall_paise: Number(src.shortfallPaise),
            }
          : null,
        not_processed_reason: src
          ? null
          : await this.whyNotProcessed(tx.createdAt),
        rows: await this.ledgerRows(rows),
      },
    };
  }

  private async whyNotProcessed(at: Date) {
    const s = await this.cards.settings();
    if (!s.startAt || at < s.startAt)
      return 'Made before the cash card start date: it never pays.';
    if (!s.enabled) return 'The cash card switch is off.';
    return 'Not processed yet (the worker runs every minute), or it came while the switch was off.';
  }

  // ---------------------------------------------------------------- fixes

  /** Plan for taking back what one recharge paid: per person, what they got, hold now, and lose. */
  private async reversePlan(sourceId: bigint) {
    const src = await this.prisma.cashCardSource.findUnique({
      where: { id: sourceId },
    });
    if (!src) cashCardError('NOT_FOUND', 'No such recharge record.', 'missing');
    const earns = await this.prisma.cashCardLedger.findMany({
      where: { sourceId, kind: 'EARN' },
      orderBy: { userId: 'asc' },
    });
    const wallets = await this.prisma.cashCardWallet.findMany({
      where: { userId: { in: earns.map((e) => e.userId) } },
    });
    const byUser = new Map(wallets.map((w) => [w.userId.toString(), w]));
    const left = new Map<string, bigint>(); // one person can appear once per source, but stay safe
    const people = await this.users(earns.map((e) => e.userId));
    const lines = earns.map((e) => {
      const key = e.userId.toString();
      const has = left.get(key) ?? this.effective(byUser.get(key) ?? null);
      const take = has < e.amountPaise ? has : e.amountPaise;
      left.set(key, has - take);
      return {
        ledger_id: e.id,
        user_id: e.userId,
        level: e.level,
        user: person(people.get(key)),
        earned_paise: Number(e.amountPaise),
        balance_now_paise: Number(has),
        take_paise: Number(take),
        shortfall_paise: Number(e.amountPaise - take),
      };
    });
    const sum = (k: 'earned_paise' | 'take_paise' | 'shortfall_paise') =>
      lines.reduce((a, l) => a + l[k], 0);
    return {
      src,
      lines,
      totals: {
        earned_paise: sum('earned_paise'),
        take_paise: sum('take_paise'),
        shortfall_paise: sum('shortfall_paise'),
      },
    };
  }

  async reverse(
    actor: AuthUser,
    sourceIdRaw: string,
    body: { reason?: unknown; preview?: unknown },
  ) {
    const sourceId = idOf(sourceIdRaw, 'source id');
    const plan = await this.reversePlan(sourceId);
    const view = (p: typeof plan) => ({
      source_id: p.src.id.toString(),
      status: p.src.status,
      lines: p.lines.map(({ ledger_id: _l, user_id: _u, ...rest }) => rest),
      totals: p.totals,
    });
    if (body?.preview === true || body?.preview === 'true')
      return { data: { preview: true, ...view(plan) } };

    const reason = reasonOf(body?.reason);
    await this.checkBig(actor, BigInt(plan.totals.earned_paise));
    if (plan.src.status === 'reversed')
      cashCardError(
        'ALREADY_REVERSED',
        'This recharge was already taken back.',
      );
    if (plan.src.status !== 'paid')
      cashCardError('NOTHING_TO_REVERSE', 'This recharge paid nobody.');

    const result = await this.prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<{ status: string }[]>`
        SELECT status FROM cash_card_sources WHERE id = ${sourceId} FOR UPDATE`;
      if (locked?.status !== 'paid')
        cashCardError(
          'ALREADY_REVERSED',
          'This recharge was already taken back.',
        );
      const earns = await tx.cashCardLedger.findMany({
        where: { sourceId, kind: 'EARN' },
        orderBy: [{ userId: 'asc' }, { id: 'asc' }],
      });
      let shortfall = 0n;
      let taken = 0n;
      for (const e of earns) {
        const r = await this.cards.debit(tx, {
          userId: e.userId,
          amountPaise: e.amountPaise,
          kind: 'REVERSE',
          referenceId: `reverse:${sourceId}:${e.id}`,
          takeWhatIsLeft: true,
          sourceId,
          level: e.level ?? undefined,
          otherUserId: e.otherUserId ?? undefined,
          adminId: actor.id,
          reason,
          meta: { earned_paise: Number(e.amountPaise) },
        });
        taken += r.taken;
        shortfall += e.amountPaise - r.taken;
      }
      await tx.cashCardSource.update({
        where: { id: sourceId },
        data: { status: 'reversed', shortfallPaise: shortfall },
      });
      return { taken, shortfall };
    });
    this.logger.warn(
      `cash card source ${sourceId} reversed by admin ${actor.id}: took ${result.taken}, short ${result.shortfall}`,
    );
    return {
      data: {
        preview: false,
        ...view(await this.reversePlan(sourceId)),
        taken_paise: Number(result.taken),
        shortfall_paise: Number(result.shortfall),
      },
    };
  }

  /** + / − on one wallet. The amount is typed twice; a debit may not go below 0. */
  async adjust(
    actor: AuthUser,
    body: {
      user_id?: unknown;
      amount_paise?: unknown;
      confirm_amount_paise?: unknown;
      reason?: unknown;
      request_id?: unknown;
      preview?: unknown;
    },
  ) {
    const userId = idOf(body?.user_id, 'user_id');
    const isPreview = body?.preview === true || body?.preview === 'true';
    if (!isPreview) {
      // A repeated click returns what the first one did.
      const done = await this.prisma.cashCardLedger.findUnique({
        where: {
          userId_referenceId: {
            userId,
            referenceId: `adjust:${requestId(body?.request_id)}`,
          },
        },
      });
      if (done)
        return {
          data: {
            preview: false,
            replay: true,
            after_paise: Number(done.balanceAfter),
            amount_paise: Number(done.amountPaise),
          },
        };
    }
    const amount = paise(body?.amount_paise, 'amount_paise', true);
    if (amount === 0n) cashCardError('VALIDATION_ERROR', 'Amount cannot be 0');
    const u = await this.prisma.user.findUnique({
      where: { id: userId },
      select: USER_SELECT,
    });
    if (!u) cashCardError('USER_NOT_FOUND', 'No such user.', 'missing');
    const s = await this.cards.settings();
    const w = await this.prisma.cashCardWallet.findUnique({
      where: { userId },
    });
    const before = this.effective(w);
    const isSeller = u.role === 'seller';
    const after = before + amount;
    const preview = {
      user: person(u),
      before_paise: Number(before),
      amount_paise: Number(amount),
      after_paise: Number(after),
      expires_at:
        after <= 0n || isSeller
          ? null
          : (before > 0n && w?.expiresAt
              ? w.expiresAt
              : new Date(Date.now() + s.validDays * DAY_MS)
            ).toISOString(),
      starts_new_clock: amount > 0n && !isSeller && before === 0n,
      needs_superadmin: (amount < 0n ? -amount : amount) > s.adminBigPaise,
    };
    if (after < 0n)
      cashCardError(
        'INSUFFICIENT_BALANCE',
        `The card has only ${rupees(before)}; you cannot take more than that.`,
      );
    if (body?.preview === true || body?.preview === 'true')
      return { data: { preview: true, ...preview } };

    const reqId = requestId(body?.request_id);
    const reason = reasonOf(body?.reason);
    if (
      paise(body?.confirm_amount_paise, 'confirm_amount_paise', true) !== amount
    ) {
      cashCardError(
        'CONFIRM_MISMATCH',
        'The amount typed again does not match.',
      );
    }
    await this.checkBig(actor, amount);
    const ref = `adjust:${reqId}`;
    const prior = await this.prisma.cashCardLedger.findUnique({
      where: { userId_referenceId: { userId, referenceId: ref } },
    });
    if (!prior) {
      await this.prisma.$transaction(async (tx) => {
        if (amount > 0n) {
          await this.cards.credit(tx, {
            userId,
            amountPaise: amount,
            kind: 'ADMIN_ADJUST',
            referenceId: ref,
            isSeller,
            validDays: s.validDays,
            adminId: actor.id,
            reason,
          });
        } else {
          await this.cards.debit(tx, {
            userId,
            amountPaise: -amount,
            kind: 'ADMIN_ADJUST',
            referenceId: ref,
            adminId: actor.id,
            reason,
          });
        }
      });
      this.logger.warn(
        `cash card adjust ${amount} for user ${userId} by admin ${actor.id}: ${reason}`,
      );
    }
    const now = await this.prisma.cashCardWallet.findUnique({
      where: { userId },
    });
    return {
      data: {
        preview: false,
        ...preview,
        after_paise: Number(now?.balancePaise ?? 0n),
        expires_at: now?.expiresAt?.toISOString() ?? null,
      },
    };
  }

  /** Coin sellers holding cash cards, biggest first. */
  async sellers(q: { page?: string; q?: string; all?: string }) {
    const page = Math.max(1, Number(q.page) || 1);
    const limit = 25;
    const term = String(q.q ?? '').trim();
    // Sellers are a short list: find them first, then their wallets.
    const sellerIds = (
      await this.prisma.user.findMany({
        where: {
          role: 'seller',
          ...(term
            ? {
                OR: [
                  { displayId: { contains: term } },
                  {
                    displayName: {
                      contains: term,
                      mode: 'insensitive' as const,
                    },
                  },
                ],
              }
            : {}),
        },
        select: { id: true },
      })
    ).map((u) => u.id);
    const where: Prisma.CashCardWalletWhereInput = {
      userId: { in: sellerIds },
      ...(q.all === 'true' ? {} : { balancePaise: { gt: 0n } }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.cashCardWallet.findMany({
        where,
        orderBy: [{ balancePaise: 'desc' }, { userId: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.cashCardWallet.count({ where }),
    ]);
    const ids = rows.map((r) => r.userId);
    const [people, got, settled] = await Promise.all([
      this.users(ids),
      this.prisma.cashCardLedger.groupBy({
        by: ['userId'],
        where: { userId: { in: ids }, kind: 'FROM_USER' },
        _sum: { amountPaise: true },
        _max: { createdAt: true },
      }),
      this.prisma.cashCardLedger.groupBy({
        by: ['userId'],
        where: { userId: { in: ids }, kind: 'SETTLE' },
        _sum: { amountPaise: true, coins: true },
        _max: { createdAt: true },
      }),
    ]);
    const s = await this.cards.settings();
    return {
      data: {
        coins_per_inr: s.sellerCoinsPerInr,
        items: rows.map((r) => {
          const g = got.find((x) => x.userId === r.userId);
          const st = settled.find((x) => x.userId === r.userId);
          return {
            seller: person(people.get(r.userId.toString())),
            balance_paise: Number(r.balancePaise),
            balance_coins: Number(
              (r.balancePaise * BigInt(s.sellerCoinsPerInr)) / 100n,
            ),
            received_paise: Number(g?._sum.amountPaise ?? 0n),
            last_received_at: g?._max.createdAt?.toISOString() ?? null,
            settled_paise: Math.abs(Number(st?._sum.amountPaise ?? 0n)),
            settled_coins: Number(st?._sum.coins ?? 0n),
            last_settled_at: st?._max.createdAt?.toISOString() ?? null,
          };
        }),
        total,
        page,
        limit,
        total_pages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  /** Seller's cash card → coins in their wallet at the seller rate. */
  async settle(
    actor: AuthUser,
    body: {
      seller_id?: unknown;
      amount_paise?: unknown;
      confirm_amount_paise?: unknown;
      reason?: unknown;
      request_id?: unknown;
      preview?: unknown;
    },
  ) {
    const sellerId = idOf(body?.seller_id, 'seller_id');
    if (!(body?.preview === true || body?.preview === 'true')) {
      const done = await this.prisma.cashCardLedger.findUnique({
        where: {
          userId_referenceId: {
            userId: sellerId,
            referenceId: `settle:${requestId(body?.request_id)}`,
          },
        },
      });
      if (done)
        return {
          data: {
            preview: false,
            replay: true,
            after_paise: Number(done.balanceAfter),
            amount_paise: Number(-done.amountPaise),
            coins: Number(done.coins ?? 0n),
          },
        };
    }
    const amount = paise(body?.amount_paise, 'amount_paise');
    if (amount <= 0n)
      cashCardError('VALIDATION_ERROR', 'Amount must be more than 0');
    const seller = await this.prisma.user.findUnique({
      where: { id: sellerId },
      select: USER_SELECT,
    });
    if (!seller || seller.role !== 'seller')
      cashCardError('NOT_A_SELLER', 'This user is not a coin seller.');
    const s = await this.cards.settings();
    const w = await this.prisma.cashCardWallet.findUnique({
      where: { userId: sellerId },
    });
    const before = w?.balancePaise ?? 0n;
    if (amount > before)
      cashCardError(
        'INSUFFICIENT_BALANCE',
        `This seller's card has only ${rupees(before)}.`,
      );
    const coins = (amount * BigInt(s.sellerCoinsPerInr)) / 100n;
    if (coins <= 0n)
      cashCardError(
        'VALIDATION_ERROR',
        'Amount is too small to give any coins',
      );
    const preview = {
      seller: person(seller),
      before_paise: Number(before),
      amount_paise: Number(amount),
      after_paise: Number(before - amount),
      coins: Number(coins),
      coins_per_inr: s.sellerCoinsPerInr,
      needs_superadmin: amount > s.adminBigPaise,
    };
    if (body?.preview === true || body?.preview === 'true')
      return { data: { preview: true, ...preview } };

    const reqId = requestId(body?.request_id);
    const reason =
      String(body?.reason ?? '')
        .trim()
        .slice(0, 500) || 'Seller settlement';
    if (paise(body?.confirm_amount_paise, 'confirm_amount_paise') !== amount) {
      cashCardError(
        'CONFIRM_MISMATCH',
        'The amount typed again does not match.',
      );
    }
    await this.checkBig(actor, amount);
    const ref = `settle:${reqId}`;
    const prior = await this.prisma.cashCardLedger.findUnique({
      where: { userId_referenceId: { userId: sellerId, referenceId: ref } },
    });
    if (!prior) {
      await this.prisma.$transaction(async (tx) => {
        await this.cards.debit(tx, {
          userId: sellerId,
          amountPaise: amount,
          kind: 'SETTLE',
          referenceId: ref,
          coins,
          adminId: actor.id,
          reason,
        });
        await this.ledger.creditCoins(
          tx,
          sellerId,
          coins,
          'CASH_CARD_SETTLE',
          'Cash card settled',
          `cash_card_settle_${reqId}`,
          null,
          {
            source: 'cash_card',
            amount_paise: Number(amount),
            coins_per_inr: s.sellerCoinsPerInr,
            admin_id: Number(actor.id),
          },
        );
      });
      this.logger.warn(
        `cash card settle ${amount} paise -> ${coins} coins for seller ${sellerId} by admin ${actor.id}`,
      );
      void this.fcm
        .sendUserNotification({
          userId: sellerId,
          title: 'Cash cards settled',
          body: `${rupees(amount)} of cash cards became ${coins.toLocaleString('en-US')} coins in your wallet.`,
          data: { type: 'cash_card', outcome: 'settled' },
        })
        .catch(() => undefined);
    }
    const now = await this.prisma.cashCardWallet.findUnique({
      where: { userId: sellerId },
    });
    return {
      data: {
        preview: false,
        ...preview,
        after_paise: Number(now?.balancePaise ?? 0n),
      },
    };
  }
}
