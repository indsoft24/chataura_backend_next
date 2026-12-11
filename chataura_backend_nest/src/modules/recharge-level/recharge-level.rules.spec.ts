import { levelsError, levelsReached, parseLevels, rechargeLevelSettings } from './recharge-level.rules';

describe('recharge level rules', () => {
  it('is off with no levels by default', () => {
    const s = rechargeLevelSettings({});
    expect(s.enabled).toBe(false);
    expect(s.startAt).toBeNull();
    expect(s.levels).toEqual([]);
    expect(s.sellerCoinsPerInr).toBe(50_000);
  });

  it('parses levels, drops bad rows, sorts', () => {
    const l = parseLevels([
      { level: 2, min_inr: 1000, frame_id: '7', entry_bar_id: null },
      { level: 1, min_inr: 100, frame_id: 0 },
      { level: 11, min_inr: 5 },
      { level: 3, min_inr: 0 },
    ]);
    expect(l.map((x) => x.level)).toEqual([1, 2]);
    expect(l[0].frameId).toBeNull();
    expect(l[1].frameId).toBe(7n);
  });

  it('rejects gaps and amounts that do not go up', () => {
    expect(levelsError(parseLevels([{ level: 1, min_inr: 100 }, { level: 3, min_inr: 300 }]))).toMatch(/level 2/);
    expect(levelsError(parseLevels([{ level: 1, min_inr: 100 }, { level: 2, min_inr: 100 }]))).toMatch(/more than/);
    expect(levelsError(parseLevels([{ level: 1, min_inr: 100 }, { level: 2, min_inr: 101 }]))).toBeNull();
  });

  it('reaches every level up to the total', () => {
    const l = parseLevels([{ level: 1, min_inr: 100 }, { level: 2, min_inr: 500 }, { level: 3, min_inr: 2000 }]);
    expect(levelsReached(l, 99)).toEqual([]);
    expect(levelsReached(l, 500).map((x) => x.level)).toEqual([1, 2]);
    expect(levelsReached(l, 1e9).map((x) => x.level)).toEqual([1, 2, 3]);
  });
});
