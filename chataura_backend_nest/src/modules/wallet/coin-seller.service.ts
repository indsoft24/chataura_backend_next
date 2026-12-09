import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { presenceFields } from '../../common/presence/online-status';
import {
  istDayStart,
  normalizeCountries,
  normalizeWhatsappNumber,
  readCoinSellerTemplate,
  sellerHistoryFilter,
  sellerHistoryKind,
} from './coin-seller.rules';

export type SellerHistoryQuery = {
  page?: unknown;
  limit?: unknown;
  kind?: unknown;
  from?: unknown;
  to?: unknown;
  /** The other side of a transfer: display id or account id. */
  user?: unknown;
};

type HistoryRow = {
  id: bigint;
  type: string;
  title: string | null;
  coin_amount: bigint;
  balance_after: bigint | null;
  meta: Record<string, unknown> | null;
  created_at: Date;
  paid_minor: number | null;
  paid_currency: string | null;
};

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function metaId(meta: Record<string, unknown> | null, key: string): bigint | null {
  const v = meta?.[key];
  if (v === undefined || v === null || !/^\d+$/.test(String(v))) return null;
  return BigInt(String(v));
}

/** Only real, active sellers are ever shown — a demoted/banned/deleted seller disappears. */
const LIVE_SELLER: Prisma.UserWhereInput = {
  role: 'seller',
  deletedAt: null,
  accountStatus: 'active',
  isSuspended: false,
};

const SELLER_USER_SELECT = {
  id: true,
  displayId: true,
  name: true,
  displayName: true,
  avatarUrl: true,
  role: true,
  phone: true,
  isOnline: true,
  lastSeenAt: true,
  showOnlineStatus: true,
  deletedAt: true,
  accountStatus: true,
  isSuspended: true,
} satisfies Prisma.UserSelect;

type SellerUser = Prisma.UserGetPayload<{ select: typeof SELLER_USER_SELECT }>;

function toNumber(v: unknown, field: string): number {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0) throw new BadRequestException(`Invalid ${field}`);
  return n;
}

function validNumber(input: unknown): string {
  try {
    return normalizeWhatsappNumber(input);
  } catch (e) {
    throw new BadRequestException((e as Error).message);
  }
}

@Injectable()
export class CoinSellerService {
  constructor(private readonly prisma: PrismaService) {}

  private async template() {
    const s = await this.prisma.adminSetting.findUnique({
      where: { id: 1 },
      select: { extraSettings: true },
    });
    return readCoinSellerTemplate(s?.extraSettings as Record<string, unknown>);
  }

  // ── App: GET /wallet/coin-sellers ──

  async listForViewer(viewerId: bigint) {
    const viewer = await this.prisma.user.findUnique({
      where: { id: viewerId },
      select: { role: true, country: true, lastClientCountry: true },
    });
    // Sellers recharge through wholesale packages, not through other sellers.
    if (!viewer || viewer.role === 'seller') return { template: await this.template(), sellers: [] };

    const country = (viewer.lastClientCountry ?? viewer.country ?? '').trim().toUpperCase();
    const rows = await this.prisma.coinSellerContact.findMany({
      where: {
        isActive: true,
        userId: { not: viewerId },
        user: LIVE_SELLER,
        // Unknown viewer country: show everyone rather than an empty tab.
        ...(country ? { OR: [{ countries: { isEmpty: true } }, { countries: { has: country } }] } : {}),
      },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      include: { user: { select: SELLER_USER_SELECT } },
    });

    return {
      template: await this.template(),
      sellers: rows.map((r) => ({
        id: Number(r.id),
        user_id: Number(r.userId),
        display_id: r.user.displayId,
        name: r.user.displayName ?? r.user.name ?? r.user.displayId,
        avatar_url: r.user.avatarUrl,
        is_online: presenceFields(r.user).is_online,
        whatsapp: r.whatsappE164,
      })),
    };
  }

  // ── Admin ──

  private adminRow(r: { id: bigint; whatsappE164: string; countries: string[]; sortOrder: number; isActive: boolean; user: SellerUser }) {
    const u = r.user;
    return {
      id: Number(r.id),
      whatsapp: r.whatsappE164,
      countries: r.countries,
      sort_order: r.sortOrder,
      is_active: r.isActive,
      // Shown in admin so a listed-but-hidden seller is obvious.
      visible_in_app:
        r.isActive && u.role === 'seller' && !u.deletedAt && u.accountStatus === 'active' && !u.isSuspended,
      user: {
        id: Number(u.id),
        display_id: u.displayId,
        name: u.displayName ?? u.name,
        avatar_url: u.avatarUrl,
        role: u.role,
        phone: u.phone,
        is_online: presenceFields(u).is_online,
      },
    };
  }

  async adminList() {
    const rows = await this.prisma.coinSellerContact.findMany({
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      include: { user: { select: SELLER_USER_SELECT } },
    });
    return { template: await this.template(), sellers: rows.map((r) => this.adminRow(r)) };
  }

  async adminCreate(body: Record<string, unknown>) {
    const userId = BigInt(toNumber(body.user_id, 'user_id'));
    const whatsappE164 = validNumber(body.whatsapp);
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { role: true, deletedAt: true } });
    if (!user || user.deletedAt) throw new NotFoundException('User not found');
    if (user.role !== 'seller') throw new BadRequestException('User is not a coin seller. Set role to Coin Seller first.');

    const last = await this.prisma.coinSellerContact.aggregate({ _max: { sortOrder: true } });
    try {
      const row = await this.prisma.coinSellerContact.create({
        data: {
          userId,
          whatsappE164,
          countries: normalizeCountries(body.countries),
          isActive: body.is_active === undefined ? true : Boolean(body.is_active),
          sortOrder: (last._max.sortOrder ?? -1) + 1,
        },
        include: { user: { select: SELLER_USER_SELECT } },
      });
      return this.adminRow(row);
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException('This seller is already listed');
      }
      throw e;
    }
  }

  async adminUpdate(id: bigint, body: Record<string, unknown>) {
    const data: Prisma.CoinSellerContactUpdateInput = {};
    if (body.whatsapp !== undefined) data.whatsappE164 = validNumber(body.whatsapp);
    if (body.countries !== undefined) data.countries = normalizeCountries(body.countries);
    if (body.is_active !== undefined) data.isActive = Boolean(body.is_active);
    try {
      const row = await this.prisma.coinSellerContact.update({
        where: { id },
        data,
        include: { user: { select: SELLER_USER_SELECT } },
      });
      return this.adminRow(row);
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2025') {
        throw new NotFoundException('Seller entry not found');
      }
      throw e;
    }
  }

  async adminDelete(id: bigint) {
    await this.prisma.coinSellerContact.deleteMany({ where: { id } });
    return { deleted: true };
  }

  /** Saves the full order the admin sees (ids top → bottom). */
  async adminReorder(ids: unknown) {
    if (!Array.isArray(ids) || ids.length > 500) throw new BadRequestException('ids must be an array');
    const list = ids.map((v) => BigInt(toNumber(v, 'id')));
    await this.prisma.$transaction(
      list.map((id, index) =>
        this.prisma.coinSellerContact.updateMany({ where: { id }, data: { sortOrder: index } }),
      ),
    );
    return this.adminList();
  }

  // ── Seller history (app: own; admin: any seller) ──

  /** App: the signed-in seller's own history. */
  async historyForSeller(sellerId: bigint, q: SellerHistoryQuery) {
    const me = await this.prisma.user.findUnique({ where: { id: sellerId }, select: { role: true } });
    if (me?.role !== 'seller') throw new BadRequestException('Only coin sellers have a seller history');
    return this.history(sellerId, q);
  }

  /** Admin: any account's seller history (also works after the seller role was removed). */
  async adminHistory(sellerId: bigint, q: SellerHistoryQuery) {
    return this.history(sellerId, q);
  }

  /** Admin seller picker: every account with the seller role, plus their balance. */
  async adminSellerAccounts() {
    const users = await this.prisma.user.findMany({
      where: { role: 'seller', deletedAt: null },
      orderBy: { id: 'asc' },
      take: 500,
      select: { id: true, displayId: true, name: true, displayName: true, avatarUrl: true, walletBalance: true, accountStatus: true, isSuspended: true },
    });
    return {
      sellers: users.map((u) => ({
        id: Number(u.id),
        display_id: u.displayId,
        name: u.displayName ?? u.name,
        avatar_url: u.avatarUrl,
        coin_balance: Number(u.walletBalance),
        active: u.accountStatus === 'active' && !u.isSuspended,
      })),
    };
  }

  private async history(sellerId: bigint, q: SellerHistoryQuery) {
    const seller = await this.prisma.user.findUnique({
      where: { id: sellerId },
      select: { id: true, displayId: true, name: true, displayName: true, avatarUrl: true, role: true, walletBalance: true },
    });
    if (!seller) throw new NotFoundException('User not found');

    const limit = Math.min(Math.max(Math.floor(Number(q.limit) || 30), 1), 100);
    const page = Math.max(Math.floor(Number(q.page) || 1), 1);
    const { types, sign } = sellerHistoryFilter(q.kind);
    const from = istDayStart(q.from);
    const toDay = istDayStart(q.to);
    const to = toDay ? new Date(toDay.getTime() + ONE_DAY_MS) : null;

    // The other side of a transfer, by display id or account id.
    let other: bigint | null = null;
    const term = String(q.user ?? '').trim();
    if (term) {
      const u = await this.prisma.user.findFirst({
        where: /^\d+$/.test(term) ? { OR: [{ displayId: term }, { id: BigInt(term) }] } : { displayId: term },
        select: { id: true },
      });
      other = u?.id ?? -1n; // unknown user: matches nothing
    }

    const conds: Prisma.Sql[] = [
      Prisma.sql`t.user_id = ${sellerId}`,
      Prisma.sql`t.type IN (${Prisma.join(types)})`,
    ];
    if (sign === 'in') conds.push(Prisma.sql`t.coin_amount > 0`);
    if (sign === 'out') conds.push(Prisma.sql`t.coin_amount < 0`);
    if (from) conds.push(Prisma.sql`t.created_at >= ${from}`);
    if (to) conds.push(Prisma.sql`t.created_at < ${to}`);
    if (other !== null) {
      conds.push(Prisma.sql`COALESCE(t.meta->>'receiver_id', t.meta->>'sender_id') = ${other.toString()}`);
    }
    const where = Prisma.join(conds, ' AND ');

    const [rows, totals, received, paid] = await Promise.all([
      this.prisma.$queryRaw<HistoryRow[]>`
        SELECT t.id, t.type, t.title, t.coin_amount, t.balance_after, t.meta, t.created_at,
               p.amount_minor AS paid_minor, p.currency AS paid_currency
        FROM coin_transactions t
        LEFT JOIN coin_purchase_transactions p
          ON t.type = 'RECHARGE' AND p.razorpay_payment_id = t.reference_id
        WHERE ${where}
        ORDER BY t.created_at DESC, t.id DESC
        LIMIT ${limit + 1} OFFSET ${(page - 1) * limit}`,
      this.prisma.$queryRaw<{ type: string; incoming: boolean; coins: bigint; n: bigint }[]>`
        SELECT t.type, (t.coin_amount > 0) AS incoming, SUM(t.coin_amount)::bigint AS coins, COUNT(*)::bigint AS n
        FROM coin_transactions t WHERE ${where} GROUP BY 1, 2`,
      this.prisma.$queryRaw<{ currency: string; amount: string; n: bigint }[]>`
        SELECT t.meta->>'price_currency' AS currency, SUM((t.meta->>'price_amount')::numeric)::text AS amount, COUNT(*)::bigint AS n
        FROM coin_transactions t
        WHERE ${where} AND t.type = 'SELLER_TRANSFER' AND t.coin_amount < 0 AND t.meta ? 'price_amount'
        GROUP BY 1`,
      this.prisma.$queryRaw<{ currency: string; minor: bigint }[]>`
        SELECT p.currency, SUM(p.amount_minor)::bigint AS minor
        FROM coin_transactions t
        JOIN coin_purchase_transactions p ON p.razorpay_payment_id = t.reference_id
        WHERE ${where} AND t.type = 'RECHARGE'
        GROUP BY 1`,
    ]);

    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);

    // Names for the other side of each row.
    const ids = new Set<bigint>();
    for (const r of pageRows) {
      const id = metaId(r.meta, 'receiver_id') ?? metaId(r.meta, 'sender_id') ?? metaId(r.meta, 'admin_id');
      if (id !== null) ids.add(id);
    }
    const people = ids.size
      ? await this.prisma.user.findMany({
          where: { id: { in: [...ids] } },
          select: { id: true, displayId: true, name: true, displayName: true, avatarUrl: true },
        })
      : [];
    const byId = new Map(people.map((u) => [u.id.toString(), u]));

    const sum = (type: string, incoming: boolean) =>
      totals.filter((t) => t.type === type && t.incoming === incoming).reduce((a, t) => a + Number(t.coins), 0);
    const count = (type: string, incoming: boolean) =>
      totals.filter((t) => t.type === type && t.incoming === incoming).reduce((a, t) => a + Number(t.n), 0);
    const pricedTransfers = received.reduce((a, r) => a + Number(r.n), 0);
    const transfersOut = count('SELLER_TRANSFER', false);

    return {
      seller: {
        id: Number(seller.id),
        display_id: seller.displayId,
        name: seller.displayName ?? seller.name,
        avatar_url: seller.avatarUrl,
        role: seller.role,
        coin_balance: Number(seller.walletBalance),
      },
      summary: {
        coins_bought: sum('RECHARGE', true),
        purchases: count('RECHARGE', true),
        coins_from_admin: sum('ADMIN_CREDIT', true),
        coins_removed_by_admin: -sum('ADMIN_DEBIT', false),
        coins_received: sum('SELLER_TRANSFER', true),
        coins_transferred: -sum('SELLER_TRANSFER', false),
        transfers: transfersOut,
        coins_svip: -sum('SVIP_SELLER_GIFT', false),
        svip_gifts: count('SVIP_SELLER_GIFT', false),
        money_paid: paid.map((p) => ({ currency: p.currency, amount: Number(p.minor) / 100 })),
        money_received: received.map((r) => ({ currency: r.currency, amount: Number(r.amount) })),
        transfers_without_price: Math.max(transfersOut - pricedTransfers, 0),
      },
      items: pageRows.map((r) => {
        const kind = sellerHistoryKind(r.type, r.coin_amount);
        const otherId =
          kind === 'admin_credit' || kind === 'admin_debit'
            ? null
            : metaId(r.meta, 'receiver_id') ?? metaId(r.meta, 'sender_id');
        const u = otherId !== null ? byId.get(otherId.toString()) : undefined;
        const meta = r.meta ?? {};
        const price =
          kind === 'purchase' && r.paid_minor !== null
            ? { amount: r.paid_minor / 100, currency: r.paid_currency ?? 'INR' }
            : meta.price_amount !== undefined
              ? { amount: Number(meta.price_amount), currency: String(meta.price_currency ?? 'INR') }
              : null;
        return {
          id: Number(r.id),
          kind,
          title: r.title,
          coins: Number(r.coin_amount),
          balance_after: r.balance_after !== null ? Number(r.balance_after) : null,
          price,
          svip_level: kind === 'svip_gift' && meta.level !== undefined ? Number(meta.level) : null,
          note: typeof meta.note === 'string' ? meta.note : null,
          user: u
            ? { id: Number(u.id), display_id: u.displayId, name: u.displayName ?? u.name, avatar_url: u.avatarUrl }
            : otherId !== null
              ? { id: Number(otherId), display_id: null, name: 'Deleted user', avatar_url: null }
              : null,
          created_at: r.created_at.toISOString(),
        };
      }),
      page,
      limit,
      has_more: hasMore,
    };
  }
}
