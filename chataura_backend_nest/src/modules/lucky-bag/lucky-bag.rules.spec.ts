import { claimAmount, payoutBudget, validateAdd, validateBag } from './lucky-bag.rules';

describe('lucky bag rules', () => {
  it('keeps back 20–25% for the creator', () => {
    expect(payoutBudget(100_000n, 0)).toBe(80_000n);
    expect(payoutBudget(100_000n, 0.9999)).toBe(75_000n);
  });

  it('a full bag pays exactly the budget, every tap gets something', () => {
    for (let run = 0; run < 200; run++) {
      const slots = 1 + Math.floor(Math.random() * 50);
      let remaining = payoutBudget(BigInt(slots * 100), Math.random());
      const budget = remaining;
      let paid = 0n;
      for (let left = slots; left >= 1; left--) {
        const gift = Math.random() < 0.3 ? BigInt(Math.floor(Math.random() * 10_000)) : 0n;
        const c = claimAmount(remaining, left, gift, Math.random());
        expect(c).toBeGreaterThanOrEqual(1n);
        remaining -= c;
        paid += c;
      }
      expect(paid).toBe(budget);
      expect(remaining).toBe(0n);
    }
  });

  it('a gifter gets more than a non-gifter on the same roll', () => {
    expect(claimAmount(10_000n, 10, 5_000n, 0.5)).toBeGreaterThan(claimAmount(10_000n, 10, 0n, 0.5));
  });

  it('validates input', () => {
    expect(validateBag({ coins: 100_000, slots: 10, minutes: 10 })).toBeNull();
    expect(validateBag({ coins: 999, slots: 1, minutes: 10 })).toBe('BAD_COINS');
    expect(validateBag({ coins: 1_000, slots: 11, minutes: 10 })).toBe('TOO_LITTLE_PER_SLOT');
    expect(validateBag({ coins: 1_000, slots: 0, minutes: 10 })).toBe('BAD_SLOTS');
    expect(validateBag({ coins: 1_000, slots: 1, minutes: 61 })).toBe('BAD_MINUTES');
  });

  it('top-ups only add, within the same limits', () => {
    const bag = { totalCoins: 2_000n, slots: 10 };
    const min = 60_000;
    expect(validateAdd(bag, { coins: 1_000, slots: 2, minutes: 5 }, 4 * min)).toBeNull();
    expect(validateAdd(bag, { coins: 0, slots: 0, minutes: 0 }, min)).toBe('NOTHING_TO_ADD');
    expect(validateAdd(bag, { coins: -100, slots: 0, minutes: 0 }, min)).toBe('BAD_ADD');
    expect(validateAdd(bag, { coins: 0, slots: 11, minutes: 0 }, min)).toBe('TOO_LITTLE_PER_SLOT');
    expect(validateAdd(bag, { coins: 0, slots: 0, minutes: 30 }, 40 * min)).toBe('BAD_MINUTES');
    expect(validateAdd(bag, { coins: 0, slots: 191, minutes: 0 }, min)).toBe('BAD_SLOTS');
  });
});
