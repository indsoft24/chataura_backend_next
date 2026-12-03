jest.mock('@nestjs/schedule', () => ({ Cron: () => () => undefined }));
jest.mock('../../../common/fcm/realtime.service', () => ({ RealtimeService: class {} }));
jest.mock('../../../common/fcm/fcm.service', () => ({ FcmService: class {} }));
jest.mock('../../../common/redis/redis.service', () => ({ RedisService: class {} }));
jest.mock('../../../common/prisma/prisma.service', () => ({ PrismaService: class {} }));
jest.mock('../../wallet/ledger.service', () => ({ LedgerService: class {} }));
import { PrismaClient } from '@prisma/client';
import { RoomRewardService } from './room-reward.service';
import { rewardPeriodKey } from './room-reward.rules';

// Needs a migrated throwaway DB: SVIP_DB_TEST=1 DATABASE_URL=…/rw_tmp npx jest room-reward.weekly.db
const run = process.env.SVIP_DB_TEST ? describe : describe.skip;

run('room target weekly reset (real DB)', () => {
  const prisma = new PrismaClient();
  const tag = Date.now().toString().slice(-6);
  const svc = new RoomRewardService(prisma as never, {} as never, {} as never, {} as never, {} as never);
  jest.spyOn(svc, 'config').mockResolvedValue({ settings: { enabled: true, presenceMinutes: 10, presenceGapMinutes: 2 }, levels: [] } as never);
  let roomId = ''; let owner = 0n; let sender = 0n;
  const NOW = rewardPeriodKey(new Date());
  const OLD = '2020-01-06';
  const row = async () => (await prisma.roomRewardProgress.findUnique({ where: { roomId } }))!;
  const gift = (coins: bigint) =>
    prisma.$transaction((tx) => svc.recordGiftTx(tx, { roomId, ownerId: owner, senderId: sender, coins, category: 'standard' }));

  beforeAll(async () => {
    owner = (await prisma.user.create({ data: { password: 'x', displayId: `81${tag}` } })).id;
    sender = (await prisma.user.create({ data: { password: 'x', displayId: `82${tag}` } })).id;
    roomId = (await prisma.room.create({ data: { displayId: `8${tag}1`.slice(0, 8), title: 'W', ownerId: owner, agoraChannelName: `c${tag}` } })).id;
  });
  afterAll(async () => {
    await prisma.room.delete({ where: { id: roomId } });
    await prisma.user.deleteMany({ where: { id: { in: [owner, sender] } } });
    await prisma.$disconnect();
  });

  it('gifts in the same week add up', async () => {
    await gift(100n); await gift(250n);
    const r = await row();
    expect(r.lifetimeCoins).toBe(350n);
    expect(r.periodKey).toBe(NOW);
  });

  it('a row from an older week starts again from the new gift (level, pending cleared)', async () => {
    await prisma.roomRewardProgress.update({ where: { roomId }, data: { periodKey: OLD, lifetimeCoins: 9_000_000_000n, lastLevel: 12, pendingLevel: 13 } });
    await prisma.roomRewardGifting.updateMany({ where: { roomId }, data: { periodKey: OLD, levelCoins: 777n } });
    await gift(40n);
    const r = await row();
    expect(r.lifetimeCoins).toBe(40n);
    expect(r.lastLevel).toBe(0);
    expect(r.pendingLevel).toBeNull();
    expect(r.periodKey).toBe(NOW);
    const g = await prisma.roomRewardGifting.findUnique({ where: { roomId_userId: { roomId, userId: sender } } });
    expect(g!.levelCoins).toBe(40n);
  });

  it('the Monday job zeroes old-week rows and leaves this week alone', async () => {
    await prisma.roomRewardProgress.update({ where: { roomId }, data: { periodKey: OLD, lifetimeCoins: 5n, lastLevel: 2 } });
    expect(await svc.resetToCurrentWeek()).toBeGreaterThanOrEqual(1);
    let r = await row();
    expect(r.lifetimeCoins).toBe(0n); expect(r.lastLevel).toBe(0); expect(r.periodKey).toBe(NOW);
    await gift(10n);
    expect(await svc.resetToCurrentWeek()).toBe(0);   // nothing stale: this week's coins stay
    r = await row();
    expect(r.lifetimeCoins).toBe(10n);
  });

  it('a level can be paid once per week, again next week, never twice in one week', async () => {
    const base = { roomId, level: 1, ownerId: owner, ownerReward: 1n, partnerReward: 1n, partnerSlots: 1, partnersPaid: 0, totalPaid: 1n, roomCoinsAt: 1n, qualifiedVisitors: 1, levelSnapshot: {} };
    await prisma.roomRewardPayout.create({ data: { ...base, periodKey: '2026-11-30' } });
    await prisma.roomRewardPayout.create({ data: { ...base, periodKey: '2026-12-07' } });
    await expect(prisma.roomRewardPayout.create({ data: { ...base, periodKey: '2026-12-07' } })).rejects.toThrow();
  });
});
