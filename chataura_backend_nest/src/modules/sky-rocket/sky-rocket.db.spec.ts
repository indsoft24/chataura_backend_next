jest.mock('../../common/prisma/prisma.service', () => ({ PrismaService: class {} }));
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { LedgerService } from '../wallet/ledger.service';
import { GameHistoryService } from '../game-history/game-history.service';
import { SkyRocketService } from './sky-rocket.service';

// Needs a migrated throwaway DB: SR_DB_TEST=1 DATABASE_URL=…/games_tmp npx jest sky-rocket.db
const run = process.env.SR_DB_TEST ? describe : describe.skip;

run('Sky Rocket money flow (real DB)', () => {
  const prisma = new PrismaClient();
  const games = { assertCanPlay: () => undefined };
  const svc = new SkyRocketService(prisma as never, new LedgerService(prisma as never), new GameHistoryService(prisma as never), games as never);
  let a = 0n;
  let b = 0n;
  const wallet = async (id: bigint) => (await prisma.user.findUniqueOrThrow({ where: { id } })).walletBalance;
  const mk = async (tag: string) =>
    (await prisma.user.create({ data: { password: 'x', displayId: `sr${tag}${Date.now().toString().slice(-6)}`, walletBalance: 10_000_000n } })).id;
  /** Put the open round on a known clock: take-off `flewMs` ago, crash after `crashInMs` from now. */
  const clock = (roundId: number, x100: number, flewMs: number, crashInMs: number) => {
    const now = Date.now();
    return prisma.skyRocketRound.update({
      where: { id: BigInt(roundId) },
      data: { opensAt: new Date(now - flewMs - 10_000), flightAt: new Date(now - flewMs), crashAt: new Date(now + crashInMs), crashX100: x100 },
    });
  };

  beforeAll(async () => {
    a = await mk('a');
    b = await mk('b');
    const extra = { sky_rocket_enabled: true };
    await prisma.adminSetting.upsert({ where: { id: 1 }, create: { id: 1, extraSettings: extra }, update: { extraSettings: extra } });
  });
  afterAll(() => prisma.$disconnect());

  it('bet, cash out at the server multiplier, lose when it crashes first, next round opens', async () => {
    const s0 = (await svc.state(a)) as { phase: string; round_id: number; crash_x100: number | null };
    expect(s0.phase).toBe('betting');
    expect(s0.crash_x100).toBeNull(); // the crash point is never shown before it happens
    const [a0, b0] = [await wallet(a), await wallet(b)];
    await expect(svc.bet(a, 777, randomUUID())).rejects.toBeTruthy(); // not a chip
    await expect(svc.cashout(a)).rejects.toBeTruthy(); // no bet yet / not flying
    const id = randomUUID();
    await svc.bet(a, 1000, id);
    await svc.bet(a, 1000, id); // retry: no second charge
    await expect(svc.bet(a, 1000, randomUUID())).rejects.toBeTruthy(); // one bet per round
    await svc.bet(b, 5000, randomUUID());
    expect(await wallet(a)).toBe(a0 - 1000n);
    await expect(svc.cashout(a)).rejects.toBeTruthy(); // betting phase: not flying

    await clock(s0.round_id, 500, 5000, 60_000); // 5 s in: e^0.5 = 1.64x
    const c = await svc.cashout(a);
    expect(c.cashout_x100).toBeGreaterThanOrEqual(164);
    expect(c.cashout_x100).toBeLessThanOrEqual(166);
    expect(c.payout).toBe(Math.floor((1000 * c.cashout_x100) / 100));
    expect(await wallet(a)).toBe(a0 - 1000n + BigInt(c.payout));
    await expect(svc.cashout(a)).rejects.toBeTruthy(); // only once
    const flying = (await svc.state(b)) as { phase: string; multiplier_x100: number; crash_x100: number | null };
    expect(flying.phase).toBe('flying');
    expect(flying.crash_x100).toBeNull();

    await clock(s0.round_id, 500, 30_000, -1000); // crashed a second ago
    await expect(svc.cashout(b)).rejects.toBeTruthy(); // too late
    const s1 = (await svc.state(b)) as unknown as { phase: string; round_id: number; last_result: { crash_x100: number; seed: string; user_payout: number } };
    expect(s1.round_id).toBeGreaterThan(s0.round_id);
    expect(s1.phase).toBe('result');
    expect(s1.last_result.crash_x100).toBe(500);
    expect(s1.last_result.seed).toHaveLength(64); // revealed after the crash
    expect(s1.last_result.user_payout).toBe(0);
    expect(await wallet(b)).toBe(b0 - 5000n);
    expect(await wallet(a)).toBe(a0 - 1000n + BigInt(c.payout));
    expect(await prisma.gameHistory.count({ where: { game: 'sky_rocket', roundRef: String(s0.round_id) } })).toBe(2);
    expect((await prisma.skyRocketBet.findFirstOrThrow({ where: { userId: b, roundId: BigInt(s0.round_id) } })).status).toBe('lost');
    expect(await prisma.coinTransaction.count({ where: { userId: a, type: 'GAME_SKY_ROCKET_WIN' } })).toBe(1);
    await expect(svc.bet(a, 1000, randomUUID())).rejects.toBeTruthy(); // next round not open yet
  });

  it('an instant crash (1.00x) cannot be cashed out', async () => {
    const r = await svc.ensureRound();
    await prisma.skyRocketRound.update({ where: { id: r.id }, data: { opensAt: new Date(Date.now() - 1000) } });
    await prisma.skyRocketRound.update({ where: { id: r.id }, data: { flightAt: new Date(Date.now() + 5000), crashAt: new Date(Date.now() + 5000), crashX100: 100 } });
    await svc.bet(a, 1000, randomUUID());
    await prisma.skyRocketRound.update({ where: { id: r.id }, data: { flightAt: new Date(Date.now() - 100), crashAt: new Date(Date.now() - 100) } });
    await expect(svc.cashout(a)).rejects.toBeTruthy();
  });

  it('refuses bets while the game is off', async () => {
    await prisma.adminSetting.update({ where: { id: 1 }, data: { extraSettings: { sky_rocket_enabled: false } } });
    await expect(svc.bet(a, 1000, randomUUID())).rejects.toBeTruthy();
  });
});
