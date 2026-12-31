import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { clearAdminSettingsCache } from '../../common/cache/admin-settings-cache';
import { GameService } from '../game/game.service';
import { GameHistoryService } from '../game-history/game-history.service';
import { LedgerService } from '../wallet/ledger.service';
import {
  SR_BETTING_SECONDS,
  SR_CLOSE_GUARD_MS,
  SR_KEYS,
  SR_RESULT_SECONDS,
  SkyRocketSettings,
  cashoutPayout,
  crashX100,
  flightMs,
  multiplierX100,
  newSeed,
  readSettings,
  seedHash,
  settingsForApi,
  validChips,
  validEdge,
  validMaxBet,
} from './sky-rocket.rules';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Tx = Prisma.TransactionClient;
type Round = { id: bigint; opensAt: Date; flightAt: Date; crashAt: Date; crashX100: number; seedHash: string };

function fail(code: string, message: string): never {
  throw new BadRequestException({ success: false, error: { code, message } });
}

@Injectable()
export class SkyRocketService {
  private readonly logger = new Logger(SkyRocketService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly history: GameHistoryService,
    private readonly games: GameService,
  ) {}

  // ---------- settings ----------
  async settings(): Promise<SkyRocketSettings> {
    const row = await this.prisma.adminSetting.findUnique({ where: { id: 1 }, select: { extraSettings: true } });
    return readSettings(row?.extraSettings as Record<string, unknown> | null);
  }

  async adminView() {
    const s = await this.settings();
    return { ...settingsForApi(s), rtp_pct: 100 - s.houseEdgePct };
  }

  async updateSettings(patch: Record<string, unknown>, actorId: bigint) {
    if (patch[SR_KEYS.enabled] !== undefined && typeof patch[SR_KEYS.enabled] !== 'boolean') fail('BAD_SETTINGS', 'Enabled must be true or false');
    if (patch[SR_KEYS.houseEdgePct] !== undefined && !validEdge(patch[SR_KEYS.houseEdgePct])) fail('BAD_SETTINGS', 'House edge must be a whole number, 10 to 50');
    if (patch[SR_KEYS.maxBet] !== undefined && !validMaxBet(patch[SR_KEYS.maxBet])) fail('BAD_SETTINGS', 'Max bet must be 1,000 to 1,000,000,000');
    if (patch[SR_KEYS.chips] !== undefined && !validChips(patch[SR_KEYS.chips])) fail('BAD_SETTINGS', 'Chips: 4 whole numbers, each bigger than the last, 100 to 100,000,000');
    const next = { ...settingsForApi(await this.settings()) } as Record<string, unknown>;
    for (const k of Object.values(SR_KEYS)) if (patch[k] !== undefined) next[k] = patch[k];
    const s = readSettings(next);
    const current = await this.prisma.adminSetting.findUnique({ where: { id: 1 } });
    const extra = { ...((current?.extraSettings as Record<string, unknown>) ?? {}), ...settingsForApi(s) };
    await this.prisma.adminSetting.upsert({
      where: { id: 1 },
      create: { id: 1, extraSettings: extra as Prisma.InputJsonValue },
      update: { extraSettings: extra as Prisma.InputJsonValue },
    });
    clearAdminSettingsCache();
    this.logger.log(`Sky Rocket settings changed by admin ${actorId}: ${JSON.stringify(settingsForApi(s))}`);
    return this.adminView();
  }

  async adminStats() {
    const rows = await this.prisma.$queryRaw<Array<{ d: string; bets: bigint; payout: bigint; players: bigint; rounds: bigint }>>`
      SELECT to_char(created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS d, SUM(amount)::bigint AS bets,
        SUM(payout)::bigint AS payout, COUNT(DISTINCT user_id)::bigint AS players, COUNT(DISTINCT round_id)::bigint AS rounds
      FROM sky_rocket_bets WHERE created_at >= now() - interval '7 days' AND status <> 'placed'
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
  /** The crash point is fixed here, when the round is created, from a fresh seed (its sha256 is shown to players at once). */
  private newRound(edge: number, base: Date) {
    const seed = newSeed();
    const x = crashX100(seed, edge);
    const opensAt = base;
    const flightAt = new Date(opensAt.getTime() + SR_BETTING_SECONDS * 1000);
    return { opensAt, flightAt, crashAt: new Date(flightAt.getTime() + flightMs(x)), crashX100: x, seed, seedHash: seedHash(seed) };
  }

  /** The one open (not yet settled) round; created here if there is none (first use, or after downtime). */
  async ensureRound(): Promise<Round> {
    const find = (db: Tx | PrismaService) => db.skyRocketRound.findFirst({ where: { phase: 'betting' }, orderBy: { id: 'desc' } });
    const open = await find(this.prisma);
    if (open) return open;
    const edge = (await this.settings()).houseEdgePct;
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('sky_rocket_round_create'))`;
      return (await find(tx)) ?? tx.skyRocketRound.create({ data: this.newRound(edge, new Date()) });
    });
  }

  /** Settle the crashed round (if any) and open the next one. Safe to call from every instance every second. */
  async settleIfDue(): Promise<boolean> {
    const due = await this.prisma.skyRocketRound.findFirst({ where: { phase: 'betting', crashAt: { lte: new Date() } }, select: { id: true } });
    if (!due) return false;
    const edge = (await this.settings()).houseEdgePct;
    return this.prisma.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<Array<{ id: bigint; crash_at: Date; crash_x100: number }>>`SELECT id, crash_at, crash_x100 FROM sky_rocket_rounds WHERE phase = 'betting' AND crash_at <= now() ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`;
        const r = rows[0];
        if (!r) return false;
        const now = new Date();
        await tx.skyRocketRound.update({ where: { id: r.id }, data: { phase: 'completed', settledAt: now } });
        // Cash-outs were paid when they happened; whoever is still 'placed' flew too long.
        await tx.skyRocketBet.updateMany({ where: { roundId: r.id, status: 'placed' }, data: { status: 'lost' } });
        const bets = await tx.skyRocketBet.findMany({ where: { roundId: r.id } });
        for (const b of bets)
          await this.history.recordOne(tx, {
            userId: b.userId,
            game: 'sky_rocket',
            roundRef: r.id.toString(),
            bet: b.amount,
            payout: b.payout,
            detail: { crash_x100: r.crash_x100, cashout_x100: b.cashoutX100 },
          });
        const base = new Date(Math.max(new Date(r.crash_at).getTime(), now.getTime()) + SR_RESULT_SECONDS * 1000);
        await tx.skyRocketRound.create({ data: this.newRound(edge, base) });
        return true;
      },
      { timeout: 20_000 },
    );
  }

  /** Called every second by the engine. Does nothing unless a round has crashed, so an idle game costs one tiny query. */
  async tick() {
    if (!(await this.settings()).enabled) return;
    await this.settleIfDue();
  }

  // ---------- player ----------
  private async myBet(userId: bigint, roundId: bigint) {
    const b = await this.prisma.skyRocketBet.findUnique({ where: { roundId_userId: { roundId, userId } } });
    return b ? { amount: Number(b.amount), status: b.status, cashout_x100: b.cashoutX100, payout: Number(b.payout) } : null;
  }

  async state(userId: bigint) {
    const s = await this.settings();
    if (!s.enabled) return { enabled: false };
    await this.ensureRound();
    await this.settleIfDue();
    const round = await this.ensureRound();
    const now = Date.now();
    const [user, recent, last, agg, mine] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { walletBalance: true } }),
      this.prisma.skyRocketRound.findMany({ where: { phase: 'completed' }, orderBy: { id: 'desc' }, take: 20, select: { crashX100: true } }),
      this.prisma.skyRocketRound.findFirst({ where: { phase: 'completed' }, orderBy: { id: 'desc' } }),
      this.prisma.skyRocketBet.aggregate({ where: { roundId: round.id }, _sum: { amount: true }, _count: true }),
      this.myBet(userId, round.id),
    ]);
    const t = (d: Date) => d.getTime() - now;
    const phase = t(round.opensAt) > 0 ? 'result' : t(round.flightAt) > 0 ? 'betting' : t(round.crashAt) > 0 ? 'flying' : 'crashed';
    let lastResult: Record<string, unknown> | null = null;
    if (last && phase === 'result') {
      const m = await this.myBet(userId, last.id);
      lastResult = { round_id: Number(last.id), crash_x100: last.crashX100, seed: last.seed, seed_hash: last.seedHash, user_bet: m?.amount ?? 0, user_payout: m?.payout ?? 0, cashout_x100: m?.cashout_x100 ?? null };
    }
    return {
      enabled: true,
      round_id: Number(round.id),
      phase,
      starts_in_ms: Math.max(0, t(round.flightAt)),
      elapsed_ms: phase === 'flying' || phase === 'crashed' ? Math.min(now - round.flightAt.getTime(), round.crashAt.getTime() - round.flightAt.getTime()) : 0,
      next_in_ms: phase === 'result' ? t(round.opensAt) : 0,
      multiplier_x100: phase === 'flying' ? multiplierX100(now - round.flightAt.getTime()) : phase === 'crashed' ? round.crashX100 : 100,
      crash_x100: phase === 'crashed' ? round.crashX100 : null,
      seed_hash: round.seedHash,
      user_balance: Number(user.walletBalance),
      my_bet: mine ? { ...mine, status: phase === 'crashed' && mine.status === 'placed' ? 'lost' : mine.status } : null,
      players: agg._count,
      total_bet: Number(agg._sum.amount ?? 0n),
      history: recent.map((r) => r.crashX100),
      last_result: lastResult,
      chips: s.chips,
      max_bet: s.maxBet,
    };
  }

  async bet(userId: bigint, amountRaw: unknown, requestId: unknown) {
    const s = await this.settings();
    if (!s.enabled) fail('DISABLED', 'Sky Rocket is not available yet');
    // A number only: strings must not be coerced into a valid chip.
    const amount = typeof amountRaw === 'number' ? amountRaw : NaN;
    if (!s.chips.includes(amount) || amount > s.maxBet) fail('INVALID_AMOUNT', 'Choose a chip');
    if (typeof requestId !== 'string' || !UUID_RE.test(requestId)) fail('BAD_REQUEST', 'request_id must be a uuid');
    const uuid = requestId.toLowerCase();
    this.games.assertCanPlay(await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { role: true, staffBadgeType: true } }));

    const round = await this.ensureRound();
    const lockKey = `sky_rocket_bet_${userId}`;
    await this.prisma
      .$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
        if (await tx.skyRocketBet.findUnique({ where: { userId_clientUuid: { userId, clientUuid: uuid } } })) return; // retry: no second charge
        // Shared lock: settlement takes FOR UPDATE on the round, so a bet never lands in a round being settled.
        const cur = await tx.$queryRaw<Array<{ phase: string; opens_at: Date; flight_at: Date }>>`SELECT phase, opens_at, flight_at FROM sky_rocket_rounds WHERE id = ${round.id} FOR SHARE`;
        const c = cur[0];
        const now = Date.now();
        if (!c || c.phase !== 'betting' || now < new Date(c.opens_at).getTime() || new Date(c.flight_at).getTime() - now <= SR_CLOSE_GUARD_MS) fail('BETTING_CLOSED', 'Betting is closed');
        if (await tx.skyRocketBet.findUnique({ where: { roundId_userId: { roundId: round.id, userId } } })) fail('ALREADY_BET', 'You already have a bet in this round');
        try {
          await this.ledger.debitCoins(tx, userId, amount, 'GAME_SKY_ROCKET', 'Sky Rocket bet', `sky_rocket:bet:${uuid}`, undefined, {
            source: 'game',
            currency: 'coins',
            round_id: round.id.toString(),
          });
        } catch (e) {
          if ((e as { code?: string }).code === 'INSUFFICIENT_BALANCE') fail('INSUFFICIENT_BALANCE', 'Not enough coins');
          throw e;
        }
        await tx.skyRocketBet.create({ data: { roundId: round.id, userId, amount: BigInt(amount), clientUuid: uuid } });
      })
      .catch((e) => {
        if ((e as { code?: string }).code === 'P2002') return; // two copies of one request raced
        throw e;
      });
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { walletBalance: true } });
    return { round_id: Number(round.id), my_bet: await this.myBet(userId, round.id), balance: Number(user.walletBalance) };
  }

  /** The server reads its own clock: the multiplier the phone shows is only a picture of it. */
  async cashout(userId: bigint) {
    const s = await this.settings();
    if (!s.enabled) fail('DISABLED', 'Sky Rocket is not available yet');
    const round = await this.ensureRound();
    const lockKey = `sky_rocket_bet_${userId}`;
    const out = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
      // Shared lock: the crash settlement waits for this cash-out, and a cash-out after it sees the round completed.
      const cur = await tx.$queryRaw<Array<{ phase: string; flight_at: Date; crash_at: Date; crash_x100: number }>>`SELECT phase, flight_at, crash_at, crash_x100 FROM sky_rocket_rounds WHERE id = ${round.id} FOR SHARE`;
      const c = cur[0];
      const now = Date.now();
      if (!c || c.phase !== 'betting' || now >= new Date(c.crash_at).getTime()) fail('CRASHED', 'The rocket has already crashed');
      if (now < new Date(c.flight_at).getTime()) fail('NOT_FLYING', 'The rocket has not taken off yet');
      const bets = await tx.$queryRaw<Array<{ id: bigint; amount: bigint; status: string }>>`SELECT id, amount, status FROM sky_rocket_bets WHERE round_id = ${round.id} AND user_id = ${userId} FOR UPDATE`;
      const b = bets[0];
      if (!b) fail('NO_BET', 'You have no bet in this round');
      if (b.status !== 'placed') fail('ALREADY_CASHED', 'Already cashed out');
      const x = Math.min(multiplierX100(now - new Date(c.flight_at).getTime()), c.crash_x100);
      const payout = cashoutPayout(b.amount, x);
      await this.ledger.creditCoins(tx, userId, payout, 'GAME_SKY_ROCKET_WIN', `Sky Rocket cash out ${(x / 100).toFixed(2)}x`, `sky_rocket:cashout:${b.id}`, null, {
        source: 'game',
        currency: 'coins',
        round_id: round.id.toString(),
        cashout_x100: x,
      });
      await tx.skyRocketBet.update({ where: { id: b.id }, data: { status: 'won', cashoutX100: x, payout } });
      return { x, payout };
    });
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { walletBalance: true } });
    return { round_id: Number(round.id), cashout_x100: out.x, payout: Number(out.payout), balance: Number(user.walletBalance) };
  }
}
