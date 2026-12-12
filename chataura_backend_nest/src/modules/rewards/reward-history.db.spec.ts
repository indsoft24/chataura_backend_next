jest.mock('../../common/prisma/prisma.service', () => ({
  PrismaService: class {},
}));
jest.mock('../../common/redis/redis.service', () => ({
  RedisService: class {},
}));
import { PrismaClient } from '@prisma/client';
import { RewardHistoryService } from './reward-history.service';

// Needs a migrated throwaway DB: REWARD_DB_TEST=1 DATABASE_URL=…/reward_tmp npx jest reward-history.db
const run = process.env.REWARD_DB_TEST ? describe : describe.skip;

run('reward history pages every source (real DB)', () => {
  const prisma = new PrismaClient();
  const redis = {
    getClient: () => ({ get: async () => null, set: async () => 'OK' }),
  };
  const svc = new RewardHistoryService(prisma as never, redis as never);
  const tag = Date.now().toString().slice(-6);
  let userId = 0n;

  beforeAll(async () => {
    userId = (
      await prisma.user.create({ data: { password: 'x', displayId: `rw${tag}` } })
    ).id;
    const frame = await prisma.frame.create({ data: { name: 'Rose frame' } });
    const bar = await prisma.entryBar.create({ data: { name: 'Gold bar' } });
    const at = (min: number) => new Date(Date.UTC(2026, 11, 10, 10, min));
    // Same second on purpose for two sources: order must still be stable.
    await prisma.coinTransaction.createMany({
      data: [
        { userId, type: 'BONUS_STREAK', title: 'Streak day 3', coinAmount: 300n, createdAt: at(1) },
        { userId, type: 'BATTLE_REWARD', title: 'Battle winner reward', coinAmount: 500n, createdAt: at(2) },
        { userId, type: 'BONUS', title: 'Signup bonus', coinAmount: 50n, createdAt: at(3) },
        { userId, type: 'RECHARGE', title: 'Coin recharge', coinAmount: 9999n, createdAt: at(4) },
        { userId, type: 'BONUS_ADMOB', title: 'Ad', coinAmount: 20n, createdAt: at(5) },
      ],
    });
    await prisma.rechargeRewardLot.create({
      data: { userId, lotKey: `p:${tag}`, amountInr: 500, status: 'granted', frameId: frame.id, frameDays: 7, entryBarId: bar.id, entryBarDays: 0, createdAt: at(5) },
    });
    await prisma.rechargeRewardLot.create({
      data: { userId, lotKey: `q:${tag}`, amountInr: 50, status: 'none', createdAt: at(6) },
    });
    await prisma.rechargeLevelGrant.create({
      data: { userId, level: 2, totalInr: 1500, entryBarId: bar.id, createdAt: at(5) },
    });
    await prisma.cashCardLedger.createMany({
      data: [
        { userId, kind: 'EARN', amountPaise: 2550n, balanceAfter: 2550n, referenceId: `e1${tag}`, level: 1, createdAt: at(7) },
        { userId, kind: 'REDEEM', amountPaise: -2000n, balanceAfter: 550n, referenceId: `r1${tag}`, createdAt: at(8) },
      ],
    });
  });

  afterAll(() => prisma.$disconnect());

  const all = async (v2: boolean, category: never | null = null) => {
    const out: { id: string; type: string }[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await svc.history(userId, { cursor, limit: 2, category, tzOffsetMinutes: 330, v2 });
      out.push(...(page.items as { id: string; type: string }[]));
      cursor = page.next_cursor;
      if (++pages > 20) throw new Error('paging never ends');
    } while (cursor);
    return out;
  };

  it('v2: every earning once, newest first, spending skipped', async () => {
    const rows = await all(true);
    expect(rows.map((r) => r.type)).toEqual([
      'CASH_COMMISSION',
      'RECHARGE_LEVEL',
      'RECHARGE_GIFT',
      'BONUS_ADMOB',
      'BONUS',
      'BATTLE_REWARD',
      'BONUS_STREAK',
    ]);
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
  });

  it('v1 apps get only the old row kinds', async () => {
    const rows = await all(false);
    expect(rows.map((r) => r.type)).toEqual(['BONUS_ADMOB', 'BONUS', 'BATTLE_REWARD', 'BONUS_STREAK']);
  });

  it('rows carry items, rupees and readable text; summary adds them up', async () => {
    const page = await svc.history(userId, { limit: 10, category: null, tzOffsetMinutes: 330, v2: true });
    const items = page.items as unknown as Array<Record<string, any>>;
    const cash = items.find((i) => i.type === 'CASH_COMMISSION')!;
    expect(cash).toMatchObject({ category: 'cash', cash_paise: 2550, subtitle: 'Your invited friend recharged' });
    const gift = items.find((i) => i.type === 'RECHARGE_GIFT')!;
    expect(gift.subtitle).toBe('You recharged Rs 500');
    expect(gift.frame).toMatchObject({ name: 'Rose frame', days: 7, forever: false });
    expect(gift.entry_bar).toMatchObject({ name: 'Gold bar', days: null });
    const level = items.find((i) => i.type === 'RECHARGE_LEVEL')!;
    expect(level).toMatchObject({ title: 'Recharge level 2 reached', subtitle: 'Total recharge Rs 1500' });
    expect(level.entry_bar).toMatchObject({ name: 'Gold bar', forever: true });

    const s = page.summary as any;
    expect(s.all).toMatchObject({ coins: 870, frames: 1, entry_bars: 2, cash_paise: 2550 });
    expect(s.categories.recharge.count).toBe(2);
    expect(s.categories.cash).toMatchObject({ count: 1, cash_paise: 2550 });
    expect(s.categories.games.coins).toBe(500);
  });

  it('category filter pages only that category', async () => {
    expect((await all(true, 'recharge' as never)).map((r) => r.type)).toEqual(['RECHARGE_LEVEL', 'RECHARGE_GIFT']);
  });
});
