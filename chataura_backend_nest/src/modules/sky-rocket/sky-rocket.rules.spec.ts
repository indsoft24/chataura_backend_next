import { createHash } from 'crypto';
import { SR_MAX_X100, cashoutPayout, crashX100, flightMs, multiplierX100, newSeed, readSettings, seedHash, validEdge } from './sky-rocket.rules';

describe('Sky Rocket rules', () => {
  it('the crash point comes only from the seed, is repeatable and between 1.00x and the cap', () => {
    const seed = newSeed();
    expect(crashX100(seed, 10)).toBe(crashX100(seed, 10));
    for (let i = 0; i < 2000; i++) {
      const x = crashX100(newSeed(), 10);
      expect(x).toBeGreaterThanOrEqual(100);
      expect(x).toBeLessThanOrEqual(SR_MAX_X100);
    }
    expect(seedHash(seed)).toBe(createHash('sha256').update(seed).digest('hex'));
  });

  it('house edge: cashing out at a fixed multiplier returns about (100 - edge) %', () => {
    const n = 60_000;
    const xs = Array.from({ length: n }, () => crashX100(newSeed(), 10));
    for (const target of [150, 200, 500]) {
      const ret = (xs.filter((x) => x >= target).length * target) / 100 / n;
      expect(ret).toBeGreaterThan(0.84);
      expect(ret).toBeLessThan(0.96);
    }
    const instant = xs.filter((x) => x === 100).length / n;
    expect(instant).toBeGreaterThan(0.08);
    expect(instant).toBeLessThan(0.12);
  });

  it('a bigger edge crashes sooner', () => {
    const seed = '00'.repeat(32);
    expect(crashX100(seed, 30)).toBeLessThan(crashX100(seed, 10));
  });

  it('multiplier and flight time agree: the rocket is at the crash value exactly when the round crashes', () => {
    for (const x of [101, 150, 200, 777, 5000, SR_MAX_X100]) {
      expect(multiplierX100(flightMs(x))).toBeGreaterThanOrEqual(x);
      expect(multiplierX100(flightMs(x) - 1)).toBeLessThan(x);
    }
    expect(flightMs(100)).toBe(0);
    expect(multiplierX100(0)).toBe(100);
  });

  it('cash-out payout = amount x multiplier (rounded down)', () => {
    expect(cashoutPayout(1000n, 250)).toBe(2500n);
    expect(cashoutPayout(1001n, 150)).toBe(1501n);
    expect(cashoutPayout(1000n, 100)).toBe(1000n);
  });

  it('settings: switch off by default, edge never under 10 %', () => {
    expect(readSettings({}).enabled).toBe(false);
    expect(validEdge(9)).toBe(false);
    expect(readSettings({ sky_rocket_house_edge_pct: 3 }).houseEdgePct).toBe(10);
  });
});
