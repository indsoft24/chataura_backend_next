import { levelRewardSettings, parseRewardRows, splitDue } from './level-reward.rules';

describe('level reward rules', () => {
  it('is off with no rows by default', () => {
    const s = levelRewardSettings({});
    expect(s.enabled).toBe(false);
    expect(s.rows).toEqual([]);
    expect(s.backfill).toBe(3);
  });

  it('keeps rows with something to give, drops the rest, sorts', () => {
    const r = parseRewardRows([
      { level: 10, coins: 500, frame_id: '7', frame_days: 14 },
      { level: 5, coins: 0 },
      { level: 1, coins: 9 },
      { level: 3, entry_bar_id: 4 },
    ]);
    expect(r.map((x) => x.level)).toEqual([3, 10]);
    expect(r[0].entryBarDays).toBe(7);
    expect(r[1].frameId).toBe(7n);
    expect(r[1].frameDays).toBe(14);
  });

  it('gives the newest few and skips the older', () => {
    const due = parseRewardRows([5, 10, 15, 20, 25].map((level) => ({ level, coins: 1 })));
    const { give, skip } = splitDue(due, 3);
    expect(give.map((x) => x.level)).toEqual([15, 20, 25]);
    expect(skip.map((x) => x.level)).toEqual([10, 5]);
  });
});
