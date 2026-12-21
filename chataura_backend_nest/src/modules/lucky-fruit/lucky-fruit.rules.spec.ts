import { LF_ITEMS, betPayout, drawRound, istDay, readSettings, returnError, rtpByFruit, validWeights } from './lucky-fruit.rules';

describe('lucky fruit rules', () => {
  const s = readSettings({});
  it('default weights: every fruit returns 97-98%, bonus about once a day', () => {
    for (const [, v] of Object.entries(rtpByFruit(s))) {
      expect(v).toBeGreaterThan(97);
      expect(v).toBeLessThanOrEqual(98);
    }
    const total = Object.values(s.weights).reduce((a, b) => a + b, 0);
    expect(Math.round(total / (s.weights.lucky + s.weights.super_lucky))).toBe(2273);
    expect(returnError(s)).toBeNull();
  });
  it('saved odds or chests that pay back over 98% fall back to the built-in ones', () => {
    const old = { orange: 1879, lemon: 1879, grape: 1878, cherry: 1878, super_lucky: 100, apple: 928, watermelon: 611, mango: 358, strawberry: 189, lucky: 300 };
    expect(readSettings({ lucky_fruit_weights: old }).weights.orange).toBe(LF_ITEMS.orange.weight);
    // 5M chest paying 500k = +10%
    expect(readSettings({ lucky_fruit_chest_rewards: [500_000, 0, 0, 0, 0] }).chestRewards).toEqual([0, 0, 0, 0, 0]);
    expect(returnError({ ...s, chestRewards: [500_000, 0, 0, 0, 0] })).toMatch(/keep it at 98%/);
    expect(returnError({ ...s, chestRewards: [5_000, 0, 0, 0, 0] })).toBeNull();
  });
  it('ships off and ignores bad overrides', () => {
    expect(s.enabled).toBe(false);
    expect(readSettings({ lucky_fruit_weights: { orange: 5 } }).weights.orange).toBe(LF_ITEMS.orange.weight);
    expect(validWeights({ orange: 1 })).toBe(false);
  });
  it('no Lucky / Super Lucky once today\'s 2 are used', () => {
    const w = { ...s.weights, lucky: 5_000_000, super_lucky: 5_000_000 };
    for (let i = 0; i < 50; i++) expect(['lucky', 'super_lucky']).not.toContain(drawRound(w, 2));
    expect(['lucky', 'super_lucky']).toContain(drawRound(w, 1));
  });
  it('pays winner full; Lucky pays every 5x fruit, Super Lucky every bottom fruit, full multiplier', () => {
    expect(betPayout('apple', 1000n, 'apple')).toBe(10_000n);
    expect(betPayout('orange', 1000n, 'apple')).toBe(0n);
    expect(betPayout('orange', 1000n, 'lucky')).toBe(5_000n);
    expect(betPayout('cherry', 1000n, 'lucky')).toBe(5_000n);
    expect(betPayout('apple', 1000n, 'lucky')).toBe(0n);
    expect(betPayout('strawberry', 1000n, 'super_lucky')).toBe(45_000n);
    expect(betPayout('orange', 1000n, 'super_lucky')).toBe(0n);
    expect(betPayout('lucky', 1000n, 'lucky')).toBe(0n);
  });
  it('IST day rolls at 18:30 UTC', () => {
    expect(istDay(Date.UTC(2026, 10, 11, 18, 29))).toBe('2026-11-11');
    expect(istDay(Date.UTC(2026, 10, 11, 18, 31))).toBe('2026-11-12');
  });
});
