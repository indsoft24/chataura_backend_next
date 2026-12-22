import { randomInt } from 'crypto';
import { LF_FRUITS, LF_ITEMS, betPayout, istDay, readSettings, resolveRound, returnError, validWeights } from './lucky-fruit.rules';

describe('lucky fruit rules', () => {
  const s = readSettings({});
  it('defaults: 15% edge, spec odds, chests must stay under half the edge', () => {
    expect(s.houseEdgePct).toBe(15);
    const total = Object.values(s.weights).reduce((a, b) => a + b, 0);
    expect(s.weights.orange / total).toBeCloseTo(0.192, 2);
    expect(returnError(s)).toBeNull();
    expect(readSettings({ lucky_fruit_chest_rewards: [500_000, 0, 0, 0, 0] }).chestRewards).toEqual([0, 0, 0, 0, 0]); // 10% > 7.5%
    expect(returnError({ ...s, chestRewards: [250_000, 0, 0, 0, 0] })).toBeNull();
    expect(readSettings({ lucky_fruit_house_edge_pct: 99 }).houseEdgePct).toBe(15);
  });
  it('ships off and ignores bad overrides', () => {
    expect(s.enabled).toBe(false);
    expect(readSettings({ lucky_fruit_weights: { orange: 5 } }).weights.orange).toBe(LF_ITEMS.orange.weight);
    expect(validWeights({ orange: 1 })).toBe(false);
  });
  it('never picks a tile the round + pool cannot pay; falls back to the cheapest', () => {
    const top = ['orange', 'lemon', 'grape', 'cherry'].map((item) => ({ item, amount: 1000n }));
    for (let i = 0; i < 200; i++) {
      const r = resolveRound({ weights: s.weights, bets: top, pool: 0n, houseEdgePct: 15, recentWinners: [] });
      expect(r.payout).toBe(0n); // 4,000 bet, 3,400 budget: a 5x hit (5,000) or Lucky (20,000) is out
      expect(r.poolAfter).toBe(3400n);
    }
    const all = LF_FRUITS.map((item) => ({ item, amount: 1000n }));
    const r = resolveRound({ weights: s.weights, bets: all, pool: -100_000n, houseEdgePct: 15, recentWinners: [] });
    expect(r.payout).toBe(5000n);
    expect(r.poolAfter).toBe(6800n - 100_000n - 5000n);
    const rich = resolveRound({ weights: { ...s.weights, lucky: 10_000_000 }, bets: top, pool: 1_000_000n, houseEdgePct: 15, recentWinners: [] });
    expect(rich.winner).toBe('lucky'); // pool can carry it now
    expect(rich.payout).toBe(20_000n);
  });
  it('halves a tile that won 3 in a row', () => {
    expect(resolveRound({ weights: { orange: 1000, lemon: 1000, apple: 0, grape: 0, cherry: 0, watermelon: 0, mango: 0, strawberry: 0, lucky: 0, super_lucky: 0 }, bets: [], pool: 0n, houseEdgePct: 15, recentWinners: ['orange', 'orange', 'orange'], rand: () => 499 }).winner).toBe('orange');
    expect(resolveRound({ weights: { orange: 1000, lemon: 1000, apple: 0, grape: 0, cherry: 0, watermelon: 0, mango: 0, strawberry: 0, lucky: 0, super_lucky: 0 }, bets: [], pool: 0n, houseEdgePct: 15, recentWinners: ['orange', 'orange', 'orange'], rand: () => 500 }).winner).toBe('lemon');
  });
  it('simulation: 10,000 rounds, top-row hedgers + random players, edge 10-16%', () => {
    let pool = 0n;
    let bets = 0n;
    let paid = 0n;
    let hedgeBet = 0n;
    let hedgePaid = 0n;
    const recent: string[] = [];
    for (let i = 0; i < 10_000; i++) {
      const round: Array<{ item: string; amount: bigint; hedge?: boolean }> = [];
      for (let h = 0; h < 3; h++) for (const item of ['orange', 'lemon', 'grape', 'cherry']) round.push({ item, amount: 10_000n, hedge: true });
      for (let p = 0; p < 5; p++) round.push({ item: LF_FRUITS[randomInt(LF_FRUITS.length)], amount: BigInt([1_000, 5_000, 10_000, 50_000][randomInt(4)]) });
      const r = resolveRound({ weights: s.weights, bets: round, pool, houseEdgePct: 15, recentWinners: recent });
      pool = r.poolAfter;
      recent.unshift(r.winner);
      recent.length = Math.min(recent.length, 3);
      for (const b of round) {
        const pay = betPayout(b.item, b.amount, r.winner);
        bets += b.amount;
        paid += pay;
        if (b.hedge) {
          hedgeBet += b.amount;
          hedgePaid += pay;
        }
      }
    }
    const edge = 1 - Number(paid) / Number(bets);
    expect(edge).toBeGreaterThanOrEqual(0.1);
    expect(edge).toBeLessThanOrEqual(0.16);
    expect(Number(hedgePaid) / Number(hedgeBet)).toBeLessThan(1.03); // the 4-fruit trick no longer makes +25%
    // eslint-disable-next-line no-console
    console.log(`edge ${(edge * 100).toFixed(2)}%, hedgers get back ${((Number(hedgePaid) / Number(hedgeBet)) * 100).toFixed(2)}%, pool ${pool}`);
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
