import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';

const SHARED_CACHE_MS = 2000;
import { Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { GameHistoryService } from '../game-history/game-history.service';
import { LedgerService } from '../wallet/ledger.service';
import { GameEvents } from './game.events';
import {
  BETTING_SECONDS,
  GREEDY_FEAST,
  GREEDY_GAMES,
  GAME_WEIGHT_KEYS,
  GREEDY_ITEMS,
  GREEDY_MAX,
  GREEDY_MIN,
  GREEDY_SALAD,
  greedyOn,
  type GreedyGame,
  LUCKY77_MAX,
  LUCKY77_MIN,
  LUCKY77_OPTIONS,
  lucky77ComboError,
  pickWeighted,
  secondsRemaining,
  withWeights,
} from './game.constants';

const STAFF_ROLES = new Set([
  'admin',
  'superadmin',
  'ceo',
  'manager',
  'staff',
  'agency',
]);

const STAFF_BADGE_TYPES = new Set([
  'admin',
  'superadmin',
  'ceo',
  'manager',
  'agency',
]);

type PlayEligibilityUser = {
  role: UserRole | string;
  staffBadgeType?: string | null;
};

@Injectable()
export class GameService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly events: GameEvents,
    private readonly history: GameHistoryService,
  ) {}

  /** Odds override from admin_settings.extra_settings, read at each draw so a change applies to the next round. */
  private async oddsSetting(tx: Prisma.TransactionClient, key: string): Promise<unknown> {
    const row = await tx.adminSetting.findUnique({ where: { id: 1 }, select: { extraSettings: true } });
    return (row?.extraSettings as Record<string, unknown> | null)?.[key];
  }

  /**
   * Every player polls state/result each round; history + today's leaderboard are the same for
   * all of them, so share one load per short window (the promise also merges concurrent loads).
   * shortcut: per-instance cache, other instances may show a result up to SHARED_CACHE_MS late; move to Redis if that matters.
   */
  private readonly sharedCache = new Map<string, { at: number; value: Promise<unknown> }>();
  private cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.sharedCache.get(key);
    if (hit && Date.now() - hit.at < SHARED_CACHE_MS) return hit.value as Promise<T>;
    const value = load();
    this.sharedCache.set(key, { at: Date.now(), value });
    value.catch(() => this.sharedCache.delete(key));
    return value;
  }

  private async greedyEnabled(game: GreedyGame): Promise<boolean> {
    return this.cached(`${game}_on`, async () => {
      const row = await this.prisma.adminSetting.findUnique({ where: { id: 1 }, select: { extraSettings: true } });
      return greedyOn(game, row?.extraSettings as Record<string, unknown> | null);
    });
  }

  private async assertGreedyOn(game: GreedyGame) {
    if (await this.greedyEnabled(game)) return;
    throw new ForbiddenException({
      success: false,
      error: { code: 'GAME_DISABLED', message: `${GREEDY_GAMES[game].label} is not available right now` },
    });
  }

  /**
   * Coin sellers only are blocked from games.
   * Staff (admin/manager/ceo/superadmin) and agency are always allowed.
   */
  isCoinSeller(user: PlayEligibilityUser): boolean {
    const role = String(user.role ?? '')
      .toLowerCase()
      .trim();
    const badge = String(user.staffBadgeType ?? '')
      .toLowerCase()
      .trim();

    if (STAFF_BADGE_TYPES.has(badge)) return false;
    if (STAFF_ROLES.has(role)) return false;
    if (role === 'seller' || badge === 'coin_seller') return true;
    return false;
  }

  assertCanPlay(user: PlayEligibilityUser | UserRole | string) {
    const normalized: PlayEligibilityUser =
      typeof user === 'string' ? { role: user } : user;

    if (!this.isCoinSeller(normalized)) return;

    throw new ForbiddenException({
      success: false,
      error: {
        code: 'COIN_SELLER_GAMES_FORBIDDEN',
        message: 'Coin seller accounts cannot play games.',
      },
    });
  }

  async greedyState(userId: bigint, game: GreedyGame = 'greedy') {
    await this.assertGreedyOn(game);
    await this.settleGreedyIfDue(game);
    const round = await this.currentGreedy(game);
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
    });
    const bets = await this.prisma.greedyBet.findMany({
      where: { roundId: round.id, userId },
    });
    const userBets: Record<string, number> = {};
    for (const b of bets) {
      userBets[b.item] = (userBets[b.item] ?? 0) + Number(b.chipAmount);
    }
    const pool = await this.prisma.greedyBet.aggregate({
      where: { roundId: round.id },
      _sum: { chipAmount: true },
    });
    const remaining = secondsRemaining(round.bettingEndsAt);
    const phase =
      remaining <= 0 && round.phase === 'betting' ? 'drawing' : round.phase;
    return {
      round_id: Number(round.id),
      phase,
      seconds_remaining: remaining,
      user_balance: Number(user.walletBalance),
      user_bets: userBets,
      total_bets_pool: Number(pool._sum.chipAmount ?? 0n),
      recent_history: await this.cached(`${game}_history`, () => this.greedyHistory(15, game)),
      today_winners: await this.cached(`${game}_leaders`, () => this.greedyLeaderboard(5, game)),
      // Old apps (1.7.x) skinned by this; classic is always 'default' now.
      theme: game === 'greedy_xmas' ? 'christmas' : 'default',
    };
  }

  async greedyBet(userId: bigint, item: string, amount: number, game: GreedyGame = 'greedy') {
    const round = await this.greedyBetPrecheck(userId, [item], amount, game);
    const placed = await this.prisma.$transaction((tx) =>
      this.greedyBetTx(tx, userId, round.id, item, amount, game),
    );
    const bets = await this.prisma.greedyBet.findMany({
      where: { roundId: round.id, userId, item },
    });
    const totalOnItem = bets.reduce((s, b) => s + Number(b.chipAmount), 0);
    return {
      item,
      placed_amount: amount,
      total_on_item: totalOnItem,
      remaining_balance: Number(placed),
      round_id: Number(round.id),
    };
  }

  /** Validation shared by single and quick bets; returns the open round. */
  private async greedyBetPrecheck(userId: bigint, items: string[], amount: number, game: GreedyGame) {
    await this.assertGreedyOn(game);
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
    });
    this.assertCanPlay(user);
    if (items.some((item) => !GREEDY_ITEMS[item])) {
      throw new BadRequestException({
        success: false,
        error: { code: 'INVALID_ITEM', message: 'Invalid item' },
      });
    }
    if (
      !Number.isSafeInteger(amount) ||
      amount < GREEDY_MIN ||
      amount > GREEDY_MAX
    ) {
      throw new BadRequestException({
        success: false,
        error: { code: 'INVALID_AMOUNT', message: 'Invalid bet amount' },
      });
    }
    const round = await this.currentGreedy(game);
    const remaining = secondsRemaining(round.bettingEndsAt);
    if (remaining <= 1 || round.phase !== 'betting') {
      throw new BadRequestException({
        success: false,
        error: { code: 'BETTING_CLOSED', message: 'Betting is closed' },
      });
    }
    return round;
  }

  /** Debit + bet row inside the caller's transaction; returns the balance after. */
  private async greedyBetTx(
    tx: Prisma.TransactionClient,
    userId: bigint,
    roundId: bigint,
    item: string,
    amount: number,
    game: GreedyGame,
  ): Promise<bigint> {
    // Shared lock on the round row. Settlement takes FOR UPDATE SKIP LOCKED on it, so a bet
    // can never land in a round that is being / has been settled (and then never be paid).
    const lockedRound = await tx.$queryRaw<
      Array<{ phase: string; betting_ends_at: Date }>
    >`SELECT phase, betting_ends_at FROM greedy_rounds WHERE id = ${roundId} AND game = ${game} FOR SHARE`;
    const current = lockedRound[0];
    if (!current || current.phase !== 'betting' || secondsRemaining(new Date(current.betting_ends_at)) <= 1) {
      throw new BadRequestException({
        success: false,
        error: { code: 'BETTING_CLOSED', message: 'Betting is closed' },
      });
    }
    const spec = GREEDY_ITEMS[item];
    try {
      const { after } = await this.ledger.debitCoins(
        tx,
        userId,
        amount,
        'GAME_GREEDY',
        `${GREEDY_GAMES[game].label} bet ${item}`,
        // Unique per bet: a repeated reference is treated as a replay (no debit) yet the bet row
        // would still be written — a free bet. Date.now() collided for same-millisecond bets.
        `${game}_${roundId}_${item}_${randomUUID()}`,
        undefined,
        { source: 'game', currency: 'coins', game, round_id: roundId.toString(), item },
      );
      await tx.greedyBet.create({
        data: {
          roundId,
          userId,
          item,
          chipAmount: BigInt(amount),
          multiplier: spec.multiplier,
          potentialPayout: BigInt(amount * spec.multiplier),
        },
      });
      return after;
    } catch (e) {
      if ((e as { code?: string }).code === 'INSUFFICIENT_BALANCE') {
        throw new BadRequestException({
          success: false,
          error: {
            code: 'INSUFFICIENT_BALANCE',
            message: 'Insufficient coin balance',
          },
        });
      }
      throw e;
    }
  }

  /** All 4 items in one transaction: either every bet is placed or none (no partial charge). */
  async greedyQuickBet(userId: bigint, type: string, chipAmount: number, game: GreedyGame = 'greedy') {
    const kind = type === 'veggie' || type === 'salad' ? 'salad' : 'feast';
    const items = kind === 'salad' ? GREEDY_SALAD : GREEDY_FEAST;
    const round = await this.greedyBetPrecheck(userId, items, chipAmount, game);
    const lastBalance = await this.prisma.$transaction(async (tx) => {
      let after = 0n;
      for (const item of items) {
        after = await this.greedyBetTx(tx, userId, round.id, item, chipAmount, game);
      }
      return after;
    });
    const bets = await this.prisma.greedyBet.findMany({
      where: { roundId: round.id, userId, item: { in: items } },
    });
    const updated: Record<string, number> = {};
    for (const b of bets) updated[b.item] = (updated[b.item] ?? 0) + Number(b.chipAmount);
    return {
      type: kind,
      items,
      total_cost: chipAmount * items.length,
      updated_bets: updated,
      remaining_balance: Number(lastBalance),
      round_id: Number(round.id),
    };
  }

  async greedyResult(userId: bigint, roundId: bigint, game: GreedyGame = 'greedy') {
    await this.settleGreedyIfDue(game, roundId);
    const round = await this.prisma.greedyRound.findFirst({
      where: { id: roundId, game },
    });
    if (!round) {
      throw new NotFoundException({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Round not found' },
      });
    }
    if (round.phase !== 'completed') {
      return this.greedyState(userId, game);
    }
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
    });
    const bets = await this.prisma.greedyBet.findMany({
      where: { roundId, userId },
    });
    const userBets: Record<string, number> = {};
    let payout = 0;
    for (const b of bets) {
      userBets[b.item] = (userBets[b.item] ?? 0) + Number(b.chipAmount);
      payout += Number(b.actualPayout);
    }
    const next = await this.currentGreedy(game);
    return {
      round_id: Number(round.id),
      winning_item: round.winningItem,
      winning_multiplier: round.winningMultiplier,
      user_payout: payout,
      user_balance: Number(user.walletBalance),
      user_bets: userBets,
      phase: 'completed',
      seconds_remaining: secondsRemaining(next.bettingEndsAt),
      next_round_id: Number(next.id),
      recent_history: await this.cached(`${game}_history`, () => this.greedyHistory(15, game)),
      today_winners: await this.cached(`${game}_leaders`, () => this.greedyLeaderboard(5, game)),
    };
  }

  async greedyHistory(take = 30, game: GreedyGame = 'greedy') {
    const rows = await this.prisma.greedyRound.findMany({
      where: { phase: 'completed', game },
      orderBy: { id: 'desc' },
      take,
    });
    return rows.map((r) => ({
      round_id: Number(r.id),
      winning_item: r.winningItem,
      multiplier: r.winningMultiplier,
      settled_at: r.settledAt?.toISOString() ?? null,
    }));
  }

  async greedyLeaderboard(take = 20, game: GreedyGame = 'greedy') {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const limit = Math.max(1, Math.min(take, 100));

    const rows = await this.prisma.$queryRaw<
      Array<{
        user_id: bigint;
        name: string | null;
        avatar_url: string | null;
        total_won: bigint;
      }>
    >`
      SELECT 
        b.user_id,
        COALESCE(u.display_name, u.name) AS name,
        u.avatar_url,
        SUM(b.actual_payout)::bigint AS total_won
      FROM greedy_bets b
      JOIN greedy_rounds r ON r.id = b.round_id
      JOIN users u ON u.id = b.user_id
      WHERE b.status = 'won'
        AND r.game = ${game}
        AND b.created_at >= ${start}
      GROUP BY b.user_id, u.display_name, u.name, u.avatar_url
      ORDER BY total_won DESC
      LIMIT ${limit}
    `;

    return rows.map((row, i) => ({
      rank: i + 1,
      user_id: Number(row.user_id),
      name: row.name,
      avatar_url: row.avatar_url,
      total_won: Number(row.total_won),
    }));
  }

  async luckyState(userId: bigint) {
    await this.ensureLuckyRound();
    await this.settleLuckyIfDue();
    const round = await this.currentLucky();
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
    });
    const bets = await this.prisma.lucky77Bet.findMany({
      where: { roundId: round.id, userId },
    });
    const poolsRaw = await this.prisma.lucky77Bet.groupBy({
      by: ['option'],
      where: { roundId: round.id },
      _sum: { chipAmount: true },
    });
    const pools = { watermelon: 0, lucky_77: 0, plum: 0 };
    for (const p of poolsRaw) {
      pools[p.option as keyof typeof pools] = Number(p._sum.chipAmount ?? 0n);
    }
    const chosen = bets[0]?.option ?? null;
    const remaining = secondsRemaining(round.bettingEndsAt);
    const userBets: Record<string, number> = {};
    for (const b of bets) {
      userBets[b.option] = (userBets[b.option] ?? 0) + Number(b.chipAmount);
    }
    const phase =
      remaining <= 0 && round.phase === 'betting' ? 'drawing' : round.phase;
    return {
      round_id: Number(round.id),
      phase,
      seconds_remaining: remaining,
      user_balance: Number(user.walletBalance),
      user_chosen_option: chosen,
      user_bet_amount: bets.reduce((s, b) => s + Number(b.chipAmount), 0),
      user_bets: userBets,
      pools,
      recent_history: await this.cached('lucky77_history', async () =>
        (await this.prisma.lucky77Round.findMany({ where: { phase: 'completed' }, orderBy: { id: 'desc' }, take: 10 })).map((r) => ({
          round_id: Number(r.id),
          winning_item: r.winningItem,
          multiplier: r.winningMultiplier,
          settled_at: r.settledAt?.toISOString() ?? null,
        })),
      ),
      // Who won the last finished round, for the "last round" strip.
      last_round_winners: await this.cached('lucky77_last_winners', async () => {
        const last = await this.prisma.lucky77Round.findFirst({ where: { phase: 'completed' }, orderBy: { id: 'desc' }, select: { id: true } });
        return last ? this.luckyRoundWinners(last.id, 5) : [];
      }),
    };
  }

  /** The response for a stored bet (also returned for an idempotent retry). */
  private async luckyBetResponse(userId: bigint, roundId: bigint, option: string, placed: number) {
    const [all, user] = await Promise.all([
      this.prisma.lucky77Bet.findMany({ where: { roundId, userId, option } }),
      this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { walletBalance: true } }),
    ]);
    return {
      option,
      placed_amount: placed,
      total_on_option: all.reduce((s, b) => s + Number(b.chipAmount), 0),
      remaining_balance: Number(user.walletBalance),
      round_id: Number(roundId),
    };
  }

  private async luckyPriorBet(userId: bigint, requestId: string | null) {
    if (!requestId) return null;
    const prior = await this.prisma.lucky77Bet.findUnique({
      where: { userId_clientUuid: { userId, clientUuid: requestId } },
    });
    if (!prior) return null;
    return {
      ...(await this.luckyBetResponse(userId, prior.roundId, prior.option, Number(prior.chipAmount))),
      duplicate: true,
    };
  }

  async luckyBet(userId: bigint, option: string, amount: number, clientUuid?: string) {
    const requestId =
      typeof clientUuid === 'string' && /^[\w-]{8,64}$/.test(clientUuid) ? clientUuid : null;
    // Retry of a bet the server already took (the phone timed out): never charge twice.
    const prior = await this.luckyPriorBet(userId, requestId);
    if (prior) return prior;
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
    });
    this.assertCanPlay(user);
    if (!LUCKY77_OPTIONS[option]) {
      throw new BadRequestException({
        success: false,
        error: { code: 'INVALID_OPTION', message: 'Invalid option' },
      });
    }
    if (
      !Number.isSafeInteger(amount) ||
      amount < LUCKY77_MIN ||
      amount > LUCKY77_MAX
    ) {
      throw new BadRequestException({
        success: false,
        error: { code: 'INVALID_AMOUNT', message: 'Invalid bet amount' },
      });
    }
    await this.ensureLuckyRound();
    const round = await this.currentLucky();
    const bettingClosed = () =>
      new BadRequestException({
        success: false,
        error: { code: 'BETTING_CLOSED', message: 'Betting is closed' },
      });
    if (
      secondsRemaining(round.bettingEndsAt) <= 1 ||
      round.phase !== 'betting'
    ) {
      throw bettingClosed();
    }
    const spec = LUCKY77_OPTIONS[option];
    const lockKey = `lucky77_bet_${round.id}_${userId}`;
    let after: bigint;
    try {
      after = await this.prisma.$transaction(async (tx) => {
        // Serialize this user's bets for the round: parallel requests can no longer
        // each read "no conflicting option yet" and both get through.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
        // Shared lock on the round row. Settlement takes FOR UPDATE SKIP LOCKED on it,
        // so a bet can never be written into a round that is being / has been settled.
        const locked = await tx.$queryRaw<
          Array<{ phase: string; betting_ends_at: Date }>
        >`SELECT phase, betting_ends_at FROM lucky77_rounds WHERE id = ${round.id} FOR SHARE`;
        const current = locked[0];
        if (
          !current ||
          current.phase !== 'betting' ||
          secondsRemaining(new Date(current.betting_ends_at)) <= 1
        ) {
          throw bettingClosed();
        }

        const existing = await tx.lucky77Bet.findMany({
          where: { roundId: round.id, userId },
          select: { option: true },
        });
        const options = new Set(existing.map((e) => e.option));
        if (lucky77ComboError(options, option)) {
          throw new BadRequestException({
            success: false,
            error: {
              code: 'FRUIT_CONFLICT',
              message:
                'You can choose only one fruit per round (Watermelon or Plum). You may also add 77.',
            },
          });
        }
        if (!options.has(option) && options.size >= 2) {
          throw new BadRequestException({
            success: false,
            error: {
              code: 'MAX_OPTIONS',
              message: 'Maximum 2 options per round',
            },
          });
        }

        try {
          const { after } = await this.ledger.debitCoins(
            tx,
            userId,
            amount,
            'GAME_LUCKY77',
            `Lucky77 ${option}`,
            requestId
              ? `lucky77_${round.id}_${option}_${requestId}`
              : `lucky77_${round.id}_${option}_${Date.now()}`,
            undefined,
            {
              source: 'game',
              currency: 'coins',
              round_id: round.id.toString(),
              option,
            },
          );
          await tx.lucky77Bet.create({
            data: {
              roundId: round.id,
              userId,
              option,
              chipAmount: BigInt(amount),
              multiplier: spec.multiplier,
              potentialPayout: BigInt(amount * spec.multiplier),
              clientUuid: requestId,
            },
          });
          return after;
        } catch (e) {
          if ((e as { code?: string }).code === 'INSUFFICIENT_BALANCE') {
            throw new BadRequestException({
              success: false,
              error: {
                code: 'INSUFFICIENT_BALANCE',
                message: 'Insufficient coin balance',
              },
            });
          }
          throw e;
        }
      });
    } catch (e) {
      // Two copies of the same request raced: the second hits the unique key → the first's bet.
      if (requestId && (e as { code?: string }).code === 'P2002') {
        const dup = await this.luckyPriorBet(userId, requestId);
        if (dup) return dup;
      }
      throw e;
    }
    void after;
    return this.luckyBetResponse(userId, round.id, option, amount);
  }

  async luckyResult(userId: bigint, roundId: bigint) {
    await this.settleLuckyIfDue(roundId);
    const round = await this.prisma.lucky77Round.findUnique({
      where: { id: roundId },
    });
    if (!round) {
      throw new NotFoundException({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Round not found' },
      });
    }
    if (round.phase !== 'completed') return this.luckyState(userId);
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
    });
    const bets = await this.prisma.lucky77Bet.findMany({
      where: { roundId, userId },
    });
    const next = await this.currentLucky();
    const userBets: Record<string, number> = {};
    for (const b of bets) {
      userBets[b.option] = (userBets[b.option] ?? 0) + Number(b.chipAmount);
    }
    const poolsRaw = await this.prisma.lucky77Bet.groupBy({
      by: ['option'],
      where: { roundId },
      _sum: { chipAmount: true },
    });
    const pools = { watermelon: 0, lucky_77: 0, plum: 0 };
    for (const p of poolsRaw) {
      pools[p.option as keyof typeof pools] = Number(p._sum.chipAmount ?? 0n);
    }
    return {
      round_id: Number(round.id),
      pools,
      winning_item: round.winningItem,
      winning_multiplier: round.winningMultiplier,
      user_payout: bets.reduce((s, b) => s + Number(b.actualPayout), 0),
      user_balance: Number(user.walletBalance),
      user_chosen_option: bets[0]?.option ?? null,
      user_bet_amount: bets.reduce((s, b) => s + Number(b.chipAmount), 0),
      user_bets: userBets,
      phase: 'completed',
      seconds_remaining: secondsRemaining(next.bettingEndsAt),
      next_round_id: Number(next.id),
      round_winners: await this.luckyRoundWinners(roundId, 5),
    };
  }

  /** Real top winners of a settled round (by payout), for the result podium. */
  private async luckyRoundWinners(roundId: bigint, take = 3) {
    const rows = await this.prisma.$queryRaw<
      Array<{
        user_id: bigint;
        name: string | null;
        avatar_url: string | null;
        total_bet: bigint;
        total_won: bigint;
      }>
    >`
      SELECT
        b.user_id,
        COALESCE(u.display_name, u.name) AS name,
        u.avatar_url,
        SUM(b.chip_amount)::bigint AS total_bet,
        SUM(b.actual_payout)::bigint AS total_won
      FROM lucky77_bets b
      JOIN users u ON u.id = b.user_id
      WHERE b.round_id = ${roundId}
      GROUP BY b.user_id, u.display_name, u.name, u.avatar_url
      HAVING SUM(b.actual_payout) > 0
      ORDER BY total_won DESC
      LIMIT ${take}
    `;
    return rows.map((row, i) => ({
      rank: i + 1,
      user_id: Number(row.user_id),
      name: row.name ?? 'Player',
      avatar_url: row.avatar_url,
      total_bet: Number(row.total_bet),
      total_won: Number(row.total_won),
    }));
  }

  async ensureGreedyRound(game: GreedyGame = 'greedy') {
    const open = await this.prisma.greedyRound.findFirst({
      where: { game, phase: { in: ['betting', 'drawing'] } },
      orderBy: { id: 'desc' },
    });
    if (open) return open;

    return this.prisma.$transaction(async (tx) => {
      // Classic keeps its old lock name so a mixed old/new deploy still serialises.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${game}_round_create`}))`;
      const checkAgain = await tx.greedyRound.findFirst({
        where: { game, phase: { in: ['betting', 'drawing'] } },
        orderBy: { id: 'desc' },
      });
      if (checkAgain) return checkAgain;
      return tx.greedyRound.create({
        data: {
          game,
          phase: 'betting',
          bettingEndsAt: new Date(Date.now() + BETTING_SECONDS * 1000),
        },
      });
    });
  }

  async ensureLuckyRound() {
    const open = await this.prisma.lucky77Round.findFirst({
      where: { phase: { in: ['betting', 'drawing'] } },
      orderBy: { id: 'desc' },
    });
    if (open) return open;

    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('lucky77_round_create'))`;
      const checkAgain = await tx.lucky77Round.findFirst({
        where: { phase: { in: ['betting', 'drawing'] } },
        orderBy: { id: 'desc' },
      });
      if (checkAgain) return checkAgain;
      return tx.lucky77Round.create({
        data: {
          phase: 'betting',
          bettingEndsAt: new Date(Date.now() + BETTING_SECONDS * 1000),
        },
      });
    });
  }

  async currentGreedy(game: GreedyGame = 'greedy') {
    return await this.ensureGreedyRound(game);
  }

  async currentLucky() {
    return await this.ensureLuckyRound();
  }

  async settleGreedyIfDue(game: GreedyGame = 'greedy', roundId?: bigint) {
    const now = new Date();
    const settled = await this.prisma.$transaction(async (tx) => {
      let rows: Array<{ id: bigint; phase: string; betting_ends_at: Date }>;
      if (roundId) {
        rows = await tx.$queryRaw<
          Array<{ id: bigint; phase: string; betting_ends_at: Date }>
        >`SELECT id, phase, betting_ends_at FROM greedy_rounds WHERE id = ${roundId} AND game = ${game} AND phase != 'completed' FOR UPDATE SKIP LOCKED`;
      } else {
        rows = await tx.$queryRaw<
          Array<{ id: bigint; phase: string; betting_ends_at: Date }>
        >`SELECT id, phase, betting_ends_at FROM greedy_rounds WHERE game = ${game} AND phase != 'completed' AND betting_ends_at <= ${now} ORDER BY id ASC LIMIT 1 FOR UPDATE SKIP LOCKED`;
      }
      const current = rows[0];
      if (
        !current ||
        current.phase === 'completed' ||
        new Date(current.betting_ends_at).getTime() > Date.now()
      ) {
        return null;
      }

      // Winner rolled within single-claimer lock
      const odds = withWeights(GREEDY_ITEMS, await this.oddsSetting(tx, GAME_WEIGHT_KEYS.greedy));
      const winner = pickWeighted(odds);
      const mult = odds[winner].multiplier;

      await tx.greedyRound.update({
        where: { id: current.id },
        data: {
          phase: 'completed',
          winningItem: winner,
          winningMultiplier: mult,
          settledAt: new Date(),
        },
      });

      // Two set-based updates instead of one UPDATE per bet: settlement holds the round lock,
      // so a busy round (100+ players) used to keep every client waiting on "DRAWING".
      await tx.greedyBet.updateMany({
        where: { roundId: current.id, item: { not: winner } },
        data: { status: 'lost', actualPayout: 0n },
      });
      await tx.$executeRaw`UPDATE greedy_bets SET status = 'won', actual_payout = chip_amount * ${BigInt(mult)}
        WHERE round_id = ${current.id} AND item = ${winner}`;
      const winners = await tx.greedyBet.groupBy({
        by: ['userId'],
        where: { roundId: current.id, item: winner },
        _sum: { actualPayout: true },
      });
      // Round ids come from one sequence, and the game prefix keeps the two apart in reports.
      const winRef = `${game}_win_${current.id}`;
      const paidIds = new Set(
        (
          await tx.coinTransaction.findMany({
            where: { userId: { in: winners.map((x) => x.userId) }, referenceId: winRef },
            select: { userId: true },
          })
        ).map((x) => x.userId),
      );
      for (const w of winners) {
        const payout = w._sum.actualPayout ?? 0n;
        if (payout <= 0n) continue;
        if (!paidIds.has(w.userId)) {
          await this.ledger.creditCoins(
            tx,
            w.userId,
            payout,
            'GAME_GREEDY_WIN',
            `${GREEDY_GAMES[game].label} win ${winner}`,
            winRef,
            null,
            { source: 'game', currency: 'coins', game, round_id: current.id.toString() },
          );
        }
      }

      await this.history.recordRound(tx, game, current.id);

      return {
        roundId: current.id,
        winner,
        mult,
      };
    });

    if (!settled) return;

    if (await this.greedyEnabled(game)) await this.ensureGreedyRound(game);
    // New result: drop cached history / winners so this round shows immediately.
    this.sharedCache.delete(`${game}_history`);
    this.sharedCache.delete(`${game}_leaders`);
    this.events.emitResult(game, {
      roundId: Number(settled.roundId),
      winningItem: settled.winner,
      multiplier: settled.mult,
    });
  }

  async settleLuckyIfDue(roundId?: bigint) {
    const now = new Date();
    const settled = await this.prisma.$transaction(async (tx) => {
      let rows: Array<{ id: bigint; phase: string; betting_ends_at: Date }>;
      if (roundId) {
        rows = await tx.$queryRaw<
          Array<{ id: bigint; phase: string; betting_ends_at: Date }>
        >`SELECT id, phase, betting_ends_at FROM lucky77_rounds WHERE id = ${roundId} AND phase != 'completed' FOR UPDATE SKIP LOCKED`;
      } else {
        rows = await tx.$queryRaw<
          Array<{ id: bigint; phase: string; betting_ends_at: Date }>
        >`SELECT id, phase, betting_ends_at FROM lucky77_rounds WHERE phase != 'completed' AND betting_ends_at <= ${now} ORDER BY id ASC LIMIT 1 FOR UPDATE SKIP LOCKED`;
      }
      const current = rows[0];
      if (
        !current ||
        current.phase === 'completed' ||
        new Date(current.betting_ends_at).getTime() > Date.now()
      ) {
        return null;
      }

      const odds = withWeights(LUCKY77_OPTIONS, await this.oddsSetting(tx, GAME_WEIGHT_KEYS.lucky77));
      const winner = pickWeighted(odds);
      const mult = odds[winner].multiplier;

      await tx.lucky77Round.update({
        where: { id: current.id },
        data: {
          phase: 'completed',
          winningItem: winner,
          winningMultiplier: mult,
          settledAt: new Date(),
        },
      });

      const bets = await tx.lucky77Bet.findMany({
        where: { roundId: current.id },
      });
      const byUser = new Map<string, typeof bets>();
      for (const b of bets) {
        const k = b.userId.toString();
        byUser.set(k, [...(byUser.get(k) ?? []), b]);
      }
      for (const [, userBets] of byUser) {
        let payout = 0n;
        for (const b of userBets) {
          const won = b.option === winner;
          const actual = won ? b.chipAmount * BigInt(mult) : 0n;
          payout += actual;
          await tx.lucky77Bet.update({
            where: { id: b.id },
            data: { status: won ? 'won' : 'lost', actualPayout: actual },
          });
        }
        if (payout > 0n) {
          const winRef = `lucky77_win_${current.id}`;
          const alreadyPaid = await tx.coinTransaction.findFirst({
            where: {
              userId: userBets[0].userId,
              referenceId: winRef,
            },
          });
          if (!alreadyPaid) {
            await this.ledger.creditCoins(
              tx,
              userBets[0].userId,
              payout,
              'GAME_LUCKY77_WIN',
              `Lucky77 win ${winner}`,
              winRef,
              null,
              { source: 'game', currency: 'coins', round_id: current.id.toString() },
            );
          }
        }
      }

      await this.history.recordRound(tx, 'lucky77', current.id);

      return {
        roundId: current.id,
        winner,
        mult,
      };
    });

    if (!settled) return;

    await this.ensureLuckyRound();
    this.events.emitResult('lucky77', {
      roundId: Number(settled.roundId),
      winningItem: settled.winner,
      multiplier: settled.mult,
    });
  }

  async tick() {
    // A switched-off game opens no new rounds; a round already open is still settled and paid.
    for (const game of Object.keys(GREEDY_GAMES) as GreedyGame[]) {
      if (await this.greedyEnabled(game)) {
        const g = await this.ensureGreedyRound(game);
        this.events.emitTick(game, {
          roundId: Number(g.id),
          secondsRemaining: secondsRemaining(g.bettingEndsAt),
        });
      }
      await this.settleGreedyIfDue(game);
    }
    const l = await this.ensureLuckyRound();
    this.events.emitTick('lucky77', {
      roundId: Number(l.id),
      secondsRemaining: secondsRemaining(l.bettingEndsAt),
    });
    await this.settleLuckyIfDue();
  }
}
