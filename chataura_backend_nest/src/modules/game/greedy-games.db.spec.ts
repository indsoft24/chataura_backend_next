jest.mock('../../common/prisma/prisma.service', () => ({ PrismaService: class {} }));
import { PrismaClient } from '@prisma/client';
import { LedgerService } from '../wallet/ledger.service';
import { GameHistoryService } from '../game-history/game-history.service';
import { GameEvents } from './game.events';
import { GameService } from './game.service';

// Needs a migrated throwaway DB: GREEDY_DB_TEST=1 DATABASE_URL=…/greedy_tmp npx jest greedy-games.db
const run = process.env.GREEDY_DB_TEST ? describe : describe.skip;

run('Greedy classic vs Christmas are separate games (real DB)', () => {
  const prisma = new PrismaClient();
  const svc = new GameService(prisma as never, new LedgerService(prisma as never), new GameEvents(), new GameHistoryService(prisma as never));
  let uid = 0n;
  const wallet = async () => (await prisma.user.findUniqueOrThrow({ where: { id: uid } })).walletBalance;
  const setExtra = async (extra: object) => {
    await prisma.adminSetting.upsert({ where: { id: 1 }, create: { id: 1, extraSettings: extra }, update: { extraSettings: extra } });
    await new Promise((r) => setTimeout(r, 2100)); // the switch is cached for 2 s
  };
  const close = (id: number) =>
    prisma.greedyRound.update({ where: { id: BigInt(id) }, data: { bettingEndsAt: new Date(Date.now() - 1000) } });

  beforeAll(async () => {
    uid = (await prisma.user.create({ data: { password: 'x', displayId: `gx${Date.now().toString().slice(-7)}`, walletBalance: 100_000_000n } })).id;
  });
  afterAll(() => prisma.$disconnect());

  it('Christmas is off when the switch is missing; classic is on', async () => {
    await setExtra({});
    await expect(svc.greedyState(uid, 'greedy_xmas')).rejects.toMatchObject({ response: { error: { code: 'GAME_DISABLED' } } });
    await expect(svc.greedyState(uid, 'greedy')).resolves.toMatchObject({ theme: 'default' });
  });

  it('bets, rounds, results, payouts and history never cross games', async () => {
    await setExtra({ greedy_christmas_enabled: true });
    const c = await svc.greedyState(uid, 'greedy');
    const x = await svc.greedyState(uid, 'greedy_xmas');
    expect(x.round_id).not.toBe(c.round_id);
    expect(x.theme).toBe('christmas');

    const before = await wallet();
    // Every item backed, so each round pays whatever wins: stake x winning multiplier.
    for (const t of ['salad', 'feast']) {
      await svc.greedyQuickBet(uid, t, 10_000, 'greedy');
      await svc.greedyQuickBet(uid, t, 20_000, 'greedy_xmas');
    }
    expect(Object.values((await svc.greedyState(uid, 'greedy')).user_bets)).toEqual(Array(8).fill(10_000));
    expect(Object.values((await svc.greedyState(uid, 'greedy_xmas')).user_bets)).toEqual(Array(8).fill(20_000));

    // A round id of one game is unknown to the other.
    await expect(svc.greedyResult(uid, BigInt(c.round_id), 'greedy_xmas')).rejects.toMatchObject({ status: 404 });

    // Settling classic pays classic only; Christmas bet still open and unpaid.
    await close(c.round_id);
    await svc.settleGreedyIfDue('greedy_xmas'); // nothing due there yet
    expect((await prisma.greedyRound.findUniqueOrThrow({ where: { id: BigInt(x.round_id) } })).phase).toBe('betting');
    const rc = (await svc.greedyResult(uid, BigInt(c.round_id), 'greedy')) as { user_payout: number; winning_multiplier: number };
    const pc = 10_000 * rc.winning_multiplier;
    expect(rc.user_payout).toBe(pc);
    expect(await wallet()).toBe(before - 240_000n + BigInt(pc));

    await close(x.round_id);
    const rx = (await svc.greedyResult(uid, BigInt(x.round_id), 'greedy_xmas')) as { user_payout: number; winning_multiplier: number };
    const px = 20_000 * rx.winning_multiplier;
    expect(rx.user_payout).toBe(px);
    expect(await wallet()).toBe(before - 240_000n + BigInt(pc + px));

    const wins = await prisma.coinTransaction.findMany({ where: { userId: uid, type: 'GAME_GREEDY_WIN' }, orderBy: { id: 'asc' } });
    expect(wins.map((w) => w.referenceId)).toEqual([`greedy_win_${c.round_id}`, `greedy_xmas_win_${x.round_id}`]);
    expect(wins[1].title).toContain('Christmas');

    const hist = await prisma.gameHistory.findMany({ where: { userId: uid }, orderBy: { id: 'asc' } });
    expect(hist.map((h) => [h.game, Number(h.totalBet), Number(h.payout)])).toEqual([
      ['greedy', 80_000, pc],
      ['greedy_xmas', 160_000, px],
    ]);
    expect((await svc.greedyHistory(30, 'greedy')).map((r) => r.round_id)).not.toContain(x.round_id);
    expect((await svc.greedyHistory(30, 'greedy_xmas'))[0].round_id).toBe(x.round_id);
    const mine = async (g: 'greedy' | 'greedy_xmas') => (await svc.greedyLeaderboard(100, g)).find((r) => r.user_id === Number(uid))?.total_won;
    expect(await mine('greedy_xmas')).toBe(px);
    expect(await mine('greedy')).toBe(pc);
  });

  it('switching Christmas off refuses bets and opens no new rounds', async () => {
    await setExtra({ greedy_christmas_enabled: false });
    await expect(svc.greedyBet(uid, 'carrot', 10_000, 'greedy_xmas')).rejects.toMatchObject({ response: { error: { code: 'GAME_DISABLED' } } });
    const open = await prisma.greedyRound.findFirstOrThrow({ where: { game: 'greedy_xmas', phase: 'betting' } });
    await close(Number(open.id));
    await svc.tick();
    expect(await prisma.greedyRound.count({ where: { game: 'greedy_xmas', phase: { not: 'completed' } } })).toBe(0);
    expect(await prisma.greedyRound.count({ where: { game: 'greedy', phase: 'betting' } })).toBe(1);
  });
});
