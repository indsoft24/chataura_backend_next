import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { clearAdminSettingsCache } from '../../common/cache/admin-settings-cache';
import { GameService } from '../game/game.service';
import { GameHistoryService } from '../game-history/game-history.service';
import { LedgerService } from '../wallet/ledger.service';
import {
  TP_BETTING_SECONDS,
  TP_CLOSE_GUARD_MS,
  TP_HANDS,
  TP_KEYS,
  TP_RESULT_SECONDS,
  TeenPattiSettings,
  betPayout,
  cardCode,
  dealRound,
  payoutX100,
  readSettings,
  rtpPct,
  settingsForApi,
  validChips,
  validEdge,
  validMaxBet,
} from './teen-patti.rules';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Tx = Prisma.TransactionClient;

function fail(code: string, message: string): never {
  throw new BadRequestException({ success: false, error: { code, message } });
}
const secs = (ms: number) => Math.max(0, Math.ceil(ms / 1000));

@Injectable()
export class TeenPattiService {
  private readonly logger = new Logger(TeenPattiService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly history: GameHistoryService,
    private readonly games: GameService,
  ) {}

  // ---------- settings ----------
  async settings(): Promise<TeenPattiSettings> {
    const row = await this.prisma.adminSetting.findUnique({ where: { id: 1 }, select: { extraSettings: true } });
    return readSettings(row?.extraSettings as Record<string, unknown> | null);
  }

  async adminView() {
    const s = await this.settings();
    return { ...settingsForApi(s), rtp_pct: rtpPct(s.houseEdgePct), payout_x100: payoutX100(s.houseEdgePct) };
  }

  async updateSettings(patch: Record<string, unknown>, actorId: bigint) {
    if (patch[TP_KEYS.enabled] !== undefined && typeof patch[TP_KEYS.enabled] !== 'boolean') fail('BAD_SETTINGS', 'Enabled must be true or false');
    if (patch[TP_KEYS.houseEdgePct] !== undefined && !validEdge(patch[TP_KEYS.houseEdgePct])) fail('BAD_SETTINGS', 'House edge must be a whole number, 10 to 50');
    if (patch[TP_KEYS.maxRoundBet] !== undefined && !validMaxBet(patch[TP_KEYS.maxRoundBet])) fail('BAD_SETTINGS', 'Max bet per round must be 1,000 to 1,000,000,000');
    if (patch[TP_KEYS.chips] !== undefined && !validChips(patch[TP_KEYS.chips])) fail('BAD_SETTINGS', 'Chips: 4 whole numbers, each bigger than the last, 100 to 100,000,000');
    const next = { ...settingsForApi(await this.settings()) } as Record<string, unknown>;
    for (const k of Object.values(TP_KEYS)) if (patch[k] !== undefined) next[k] = patch[k];
    const s = readSettings(next);
    const current = await this.prisma.adminSetting.findUnique({ where: { id: 1 } });
    const extra = { ...((current?.extraSettings as Record<string, unknown>) ?? {}), ...settingsForApi(s) };
    await this.prisma.adminSetting.upsert({
      where: { id: 1 },
      create: { id: 1, extraSettings: extra as Prisma.InputJsonValue },
      update: { extraSettings: extra as Prisma.InputJsonValue },
    });
    clearAdminSettingsCache();
    this.logger.log(`3 Patti settings changed by admin ${actorId}: ${JSON.stringify(settingsForApi(s))}`);
    return this.adminView();
  }

  async adminStats() {
    const rows = await this.prisma.$queryRaw<Array<{ d: string; bets: bigint; payout: bigint; players: bigint; rounds: bigint }>>`
      SELECT to_char(created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS d, SUM(amount)::bigint AS bets,
        SUM(payout)::bigint AS payout, COUNT(DISTINCT user_id)::bigint AS players, COUNT(DISTINCT round_id)::bigint AS rounds
      FROM teen_patti_bets WHERE created_at >= now() - interval '7 days' AND status <> 'placed'
      GROUP BY 1 ORDER BY 1 DESC`;
    return {
      days: rows.map((r) => ({
        day: r.d,
        bets: Number(r.bets),
        payout: Number(r.payout),
        players: Number(r.players),
        rounds: Number(r.rounds),
        rtp: r.bets > 0n ? Math.round((Number(r.payout) / Number(r.bets)) * 10_000) / 100 : 0,
      })),
    };
  }

  // ---------- rounds ----------
  /** The one open (not yet settled) round; created here if there is none (first use, or after downtime). */
  async ensureRound(): Promise<{ id: bigint; opensAt: Date; closesAt: Date }> {
    const find = (db: Tx | PrismaService) => db.teenPattiRound.findFirst({ where: { phase: 'betting' }, orderBy: { id: 'desc' } });
    const open = await find(this.prisma);
    if (open) return open;
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('teen_patti_round_create'))`;
      return (
        (await find(tx)) ??
        tx.teenPattiRound.create({ data: { opensAt: new Date(), closesAt: new Date(Date.now() + TP_BETTING_SECONDS * 1000) } })
      );
    });
  }

  /** Deal + pay the due round (if any) and open the next one. Safe to call from every instance every second. */
  async settleIfDue(roundId?: bigint): Promise<boolean> {
    const due = await this.prisma.teenPattiRound.findFirst({
      where: { phase: 'betting', closesAt: { lte: new Date() }, ...(roundId ? { id: roundId } : {}) },
      select: { id: true },
    });
    if (!due) return false;
    const edge = (await this.settings()).houseEdgePct;
    return this.prisma.$transaction(
      async (tx) => {
        const rows = roundId
          ? await tx.$queryRaw<Array<{ id: bigint }>>`SELECT id FROM teen_patti_rounds WHERE id = ${roundId} AND phase = 'betting' AND closes_at <= now() FOR UPDATE SKIP LOCKED`
          : await tx.$queryRaw<Array<{ id: bigint }>>`SELECT id FROM teen_patti_rounds WHERE phase = 'betting' AND closes_at <= now() ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`;
        const id = rows[0]?.id;
        if (id === undefined) return false;
        const deal = dealRound();
        const hands = deal.hands.map((h) => h.map(cardCode));
        const now = new Date();
        await tx.teenPattiRound.update({
          where: { id },
          data: { phase: 'completed', hands, ranks: deal.ranks, winner: deal.winner, settledAt: now },
        });
        const bets = await tx.teenPattiBet.findMany({ where: { roundId: id }, orderBy: { id: 'asc' } });
        const perUser = new Map<bigint, { bet: bigint; payout: bigint }>();
        for (const b of bets) {
          const payout = b.hand === deal.winner ? betPayout(b.amount, edge) : 0n;
          await tx.teenPattiBet.update({ where: { id: b.id }, data: { payout, status: payout > 0n ? 'won' : 'lost' } });
          const u = perUser.get(b.userId) ?? { bet: 0n, payout: 0n };
          u.bet += b.amount;
          u.payout += payout;
          perUser.set(b.userId, u);
        }
        for (const [userId, t] of perUser) {
          if (t.payout > 0n)
            await this.ledger.creditCoins(tx, userId, t.payout, 'GAME_TEEN_PATTI_WIN', `3 Patti win ${deal.winner}`, `teen_patti:win:${id}`, null, {
              source: 'game',
              currency: 'coins',
              round_id: id.toString(),
            });
          await this.history.recordOne(tx, {
            userId,
            game: 'teen_patti',
            roundRef: id.toString(),
            bet: t.bet,
            payout: t.payout,
            detail: { winner: deal.winner, ranks: deal.ranks },
          });
        }
        const opensAt = new Date(now.getTime() + TP_RESULT_SECONDS * 1000);
        await tx.teenPattiRound.create({ data: { opensAt, closesAt: new Date(opensAt.getTime() + TP_BETTING_SECONDS * 1000) } });
        return true;
      },
      { timeout: 20_000 },
    );
  }

  /** Called every second by the engine. Does nothing unless a round is open, so an idle game costs one tiny query. */
  async tick() {
    if (!(await this.settings()).enabled) return;
    await this.settleIfDue();
  }

  // ---------- player ----------
  private async userRoundBets(userId: bigint, roundId: bigint) {
    const rows = await this.prisma.teenPattiBet.groupBy({ by: ['hand'], where: { roundId, userId }, _sum: { amount: true, payout: true } });
    const bets: Record<string, number> = {};
    let total = 0;
    let payout = 0;
    for (const r of rows) {
      bets[r.hand] = Number(r._sum.amount ?? 0n);
      total += bets[r.hand];
      payout += Number(r._sum.payout ?? 0n);
    }
    return { bets, total, payout };
  }

  /** Total bet on each hand by everyone (shown on the plates). */
  private async pools(roundId: bigint) {
    const rows = await this.prisma.teenPattiBet.groupBy({ by: ['hand'], where: { roundId }, _sum: { amount: true } });
    const out: Record<string, number> = { A: 0, B: 0, C: 0 };
    for (const r of rows) out[r.hand] = Number(r._sum.amount ?? 0n);
    return out;
  }

  private resultOf(r: { id: bigint; winner: string | null; hands: unknown; ranks: unknown; settledAt: Date | null }) {
    return {
      round_id: Number(r.id),
      winner: r.winner,
      hands: (r.hands as string[][] | null) ?? [],
      ranks: (r.ranks as string[] | null) ?? [],
      age_ms: r.settledAt ? Date.now() - r.settledAt.getTime() : 0,
    };
  }

  async state(userId: bigint) {
    const s = await this.settings();
    if (!s.enabled) return { enabled: false };
    await this.ensureRound();
    await this.settleIfDue();
    const round = await this.ensureRound();
    const now = Date.now();
    const [user, recent, last, pools] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { walletBalance: true } }),
      this.prisma.teenPattiRound.findMany({ where: { phase: 'completed' }, orderBy: { id: 'desc' }, take: 12, select: { winner: true } }),
      this.prisma.teenPattiRound.findFirst({ where: { phase: 'completed' }, orderBy: { id: 'desc' } }),
      this.pools(round.id),
    ]);
    const phase = now < round.opensAt.getTime() ? 'result' : now < round.closesAt.getTime() ? 'betting' : 'drawing';
    const mine = await this.userRoundBets(userId, round.id);
    let lastResult: (ReturnType<TeenPattiService['resultOf']> & { user_bet: number; user_payout: number }) | null = null;
    if (last && phase === 'result') {
      const m = await this.userRoundBets(userId, last.id);
      lastResult = { ...this.resultOf(last), user_bet: m.total, user_payout: m.payout };
    }
    return {
      enabled: true,
      round_id: Number(round.id),
      phase,
      seconds_remaining: secs((phase === 'result' ? round.opensAt : round.closesAt).getTime() - now),
      user_balance: Number(user.walletBalance),
      user_bets: mine.bets,
      user_total_bet: mine.total,
      pools: phase === 'result' ? { A: 0, B: 0, C: 0 } : pools,
      history: recent.map((r) => r.winner),
      last_result: lastResult,
      chips: s.chips,
      max_round_bet: s.maxRoundBet,
      payout_x100: payoutX100(s.houseEdgePct),
    };
  }

  /** The decided result of one round for this player (the phone polls this right after betting closes). */
  async result(userId: bigint, roundId: bigint) {
    await this.settleIfDue(roundId);
    const r = await this.prisma.teenPattiRound.findUnique({ where: { id: roundId } });
    if (!r) fail('NOT_FOUND', 'Round not found');
    if (r.phase !== 'completed') return { ready: false };
    const [m, user] = await Promise.all([
      this.userRoundBets(userId, roundId),
      this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { walletBalance: true } }),
    ]);
    return { ready: true, ...this.resultOf(r), user_bets: m.bets, user_bet: m.total, user_payout: m.payout, user_balance: Number(user.walletBalance) };
  }

  async bet(userId: bigint, handRaw: unknown, amountRaw: unknown, requestId: unknown) {
    const s = await this.settings();
    if (!s.enabled) fail('DISABLED', '3 Patti is not available yet');
    const hand = typeof handRaw === 'string' ? handRaw : '';
    if (!(TP_HANDS as readonly string[]).includes(hand)) fail('INVALID_OPTION', 'Choose hand A, B or C');
    // A number only: strings must not be coerced into a valid chip.
    const amount = typeof amountRaw === 'number' ? amountRaw : NaN;
    if (!s.chips.includes(amount)) fail('INVALID_AMOUNT', 'Choose a chip');
    if (typeof requestId !== 'string' || !UUID_RE.test(requestId)) fail('BAD_REQUEST', 'request_id must be a uuid');
    const uuid = requestId.toLowerCase();
    this.games.assertCanPlay(await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { role: true, staffBadgeType: true } }));

    const round = await this.ensureRound();
    const closed = () => fail('BETTING_CLOSED', 'Betting is closed');
    const lockKey = `teen_patti_bet_${userId}`;
    const balance = await this.prisma
      .$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
        const prior = await tx.teenPattiBet.findUnique({ where: { userId_clientUuid: { userId, clientUuid: uuid } } });
        if (prior) return (await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { walletBalance: true } })).walletBalance; // retry: no second charge
        // Shared lock: settlement takes FOR UPDATE on the round, so a bet never lands in a round being settled.
        const cur = await tx.$queryRaw<Array<{ phase: string; opens_at: Date; closes_at: Date }>>`SELECT phase, opens_at, closes_at FROM teen_patti_rounds WHERE id = ${round.id} FOR SHARE`;
        const c = cur[0];
        const now = Date.now();
        if (!c || c.phase !== 'betting' || now < new Date(c.opens_at).getTime() || new Date(c.closes_at).getTime() - now <= TP_CLOSE_GUARD_MS) closed();
        const mine = await tx.teenPattiBet.aggregate({ where: { roundId: round.id, userId }, _sum: { amount: true } });
        if (Number(mine._sum.amount ?? 0n) + amount > s.maxRoundBet) fail('MAX_BET', 'Round bet limit reached');
        let after: bigint;
        try {
          after = (
            await this.ledger.debitCoins(tx, userId, amount, 'GAME_TEEN_PATTI', `3 Patti hand ${hand}`, `teen_patti:bet:${uuid}`, undefined, {
              source: 'game',
              currency: 'coins',
              round_id: round.id.toString(),
              hand,
            })
          ).after;
        } catch (e) {
          if ((e as { code?: string }).code === 'INSUFFICIENT_BALANCE') fail('INSUFFICIENT_BALANCE', 'Not enough coins');
          throw e;
        }
        await tx.teenPattiBet.create({ data: { roundId: round.id, userId, hand, amount: BigInt(amount), clientUuid: uuid } });
        return after;
      })
      .catch((e) => {
        if ((e as { code?: string }).code === 'P2002') return null; // two copies of one request raced
        throw e;
      });
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { walletBalance: true } });
    const mine = await this.userRoundBets(userId, round.id);
    return { round_id: Number(round.id), hand, user_bets: mine.bets, user_total_bet: mine.total, balance: Number((balance ?? user.walletBalance) as bigint) };
  }
}
