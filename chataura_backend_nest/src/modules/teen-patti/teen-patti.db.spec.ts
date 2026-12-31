jest.mock('../../common/prisma/prisma.service', () => ({ PrismaService: class {} }));
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { LedgerService } from '../wallet/ledger.service';
import { GameHistoryService } from '../game-history/game-history.service';
import { TeenPattiService } from './teen-patti.service';

// Needs a migrated throwaway DB: TP_DB_TEST=1 DATABASE_URL=…/games_tmp npx jest teen-patti.db
const run = process.env.TP_DB_TEST ? describe : describe.skip;

run('3 Patti money flow (real DB)', () => {
  const prisma = new PrismaClient();
  const games = { assertCanPlay: () => undefined };
  const svc = new TeenPattiService(prisma as never, new LedgerService(prisma as never), new GameHistoryService(prisma as never), games as never);
  let a = 0n;
  let b = 0n;
  const wallet = async (id: bigint) => (await prisma.user.findUniqueOrThrow({ where: { id } })).walletBalance;
  const mk = async (tag: string) =>
    (await prisma.user.create({ data: { password: 'x', displayId: `tp${tag}${Date.now().toString().slice(-6)}`, walletBalance: 10_000_000n } })).id;

  beforeAll(async () => {
    a = await mk('a');
    b = await mk('b');
    const extra = { teen_patti_enabled: true };
    await prisma.adminSetting.upsert({ where: { id: 1 }, create: { id: 1, extraSettings: extra }, update: { extraSettings: extra } });
  });
  afterAll(() => prisma.$disconnect());

  it('charges once per request, pays only the winning hand (3 x 0.9), writes history, opens the next round', async () => {
    const s0 = (await svc.state(a)) as { phase: string; round_id: number };
    expect(s0.phase).toBe('betting');
    const [a0, b0] = [await wallet(a), await wallet(b)];
    await expect(svc.bet(a, 'D', 1000, randomUUID())).rejects.toBeTruthy(); // no such hand
    await expect(svc.bet(a, 'A', 777, randomUUID())).rejects.toBeTruthy(); // not a chip
    await expect(svc.bet(a, 'A', '1000', randomUUID())).rejects.toBeTruthy(); // string, not a number
    const id = randomUUID();
    await svc.bet(a, 'A', 1000, id);
    await svc.bet(a, 'A', 1000, id); // retry: no second charge
    await svc.bet(a, 'B', 5000, randomUUID());
    await svc.bet(b, 'C', 10000, randomUUID());
    expect(await wallet(a)).toBe(a0 - 6000n);

    await prisma.teenPattiRound.update({ where: { id: BigInt(s0.round_id) }, data: { closesAt: new Date(Date.now() - 1000) } });
    const ra = (await svc.result(a, BigInt(s0.round_id))) as { ready: boolean; winner: string; user_payout: number; hands: string[][]; ranks: string[] };
    expect(ra.ready).toBe(true);
    expect(ra.hands).toHaveLength(3);
    const expectA = ra.winner === 'A' ? 2700 : ra.winner === 'B' ? 13500 : 0;
    expect(ra.user_payout).toBe(expectA);
    expect(await wallet(a)).toBe(a0 - 6000n + BigInt(expectA));
    expect(await wallet(b)).toBe(b0 - 10000n + (ra.winner === 'C' ? 27000n : 0n));
    await svc.result(a, BigInt(s0.round_id)); // settling twice pays once
    expect(await wallet(a)).toBe(a0 - 6000n + BigInt(expectA));
    expect(await prisma.gameHistory.count({ where: { userId: a, game: 'teen_patti' } })).toBe(1);
    const s1 = (await svc.state(a)) as { phase: string; round_id: number; last_result: { round_id: number } };
    expect(s1.round_id).toBeGreaterThan(s0.round_id);
    expect(s1.phase).toBe('result');
    await expect(svc.bet(a, 'A', 1000, randomUUID())).rejects.toBeTruthy(); // next round not open yet
    // ledger: one debit row per bet, and at most one win row per player
    expect(await prisma.coinTransaction.count({ where: { userId: a, type: 'GAME_TEEN_PATTI' } })).toBe(2);
  });

  it('refuses bets while the game is off', async () => {
    await prisma.adminSetting.update({ where: { id: 1 }, data: { extraSettings: { teen_patti_enabled: false } } });
    await expect(svc.bet(a, 'A', 1000, randomUUID())).rejects.toBeTruthy();
  });
});
