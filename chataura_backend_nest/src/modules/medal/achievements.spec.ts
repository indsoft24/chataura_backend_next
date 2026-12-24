import { achievementList, lastWeekTop3 } from './achievements';

describe('achievementList', () => {
  const svipMedals = [1, 2, 3].map((l) => ({ svipLevel: l, imageUrl: `svip${l}.webp` }));

  it('SVIP 3 shows SVIP 3, 2, 1, then rank, recharge, level', () => {
    const list = achievementList({
      svipLevel: 3, svipMedals, senderRank: 2, receiverRank: null, rechargeLevel: 4, userLevel: 7,
    });
    expect(list.map((m) => `${m.kind}${m.level}`)).toEqual([
      'svip3', 'svip2', 'svip1', 'rank_sender2', 'recharge4', 'level7',
    ]);
    expect(list[0].image_url).toBe('svip3.webp');
  });

  it('nothing earned = empty; level 0 hidden', () => {
    expect(achievementList({
      svipLevel: 0, svipMedals, senderRank: null, receiverRank: null, rechargeLevel: 0, userLevel: 0,
    })).toEqual([]);
  });
});

describe('lastWeekTop3', () => {
  it('queries last ISO week once and reuses it all week', async () => {
    const db = { $queryRaw: jest.fn().mockResolvedValue([{ user_id: 5n }, { user_id: 9n }]) };
    const mon = new Date('2026-12-21T10:00:00Z');
    const a = await lastWeekTop3(db as never, mon);
    await lastWeekTop3(db as never, new Date('2026-12-27T23:00:00Z'));
    expect(a.sender).toEqual([5n, 9n]);
    expect(db.$queryRaw).toHaveBeenCalledTimes(2); // sender + receiver, not repeated
    const args = db.$queryRaw.mock.calls[0];
    expect(args).toContainEqual(new Date('2026-12-14T00:00:00Z'));
    expect(args).toContainEqual(new Date('2026-12-21T00:00:00Z'));
  });
});
