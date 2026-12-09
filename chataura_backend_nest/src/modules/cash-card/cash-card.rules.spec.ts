import {
  cashCardSettings,
  levelShare,
  rupees,
  sellerCoinsToPaise,
} from './cash-card.rules';

describe('cash card rules', () => {
  const s = cashCardSettings({});

  it('defaults: off, 8 paid levels, 2% then 1%, 7 days, 50,000 coins = Rs 1, Rs 100 / Rs 500 minimums', () => {
    expect(s).toMatchObject({
      enabled: false,
      startAt: null,
      paidLevels: 8,
      level1Bps: 200,
      otherBps: 100,
      validDays: 7,
      sellerCoinsPerInr: 50_000,
      redeemMinPaise: 10_000n,
      sellerMinPaise: 50_000n,
    });
  });

  it('Rs 500: level 1 = Rs 10, levels 2-8 = Rs 5, level 9 = nothing; 9% in all', () => {
    const amt = 50_000n;
    expect(levelShare(amt, 1, s)).toBe(1000n);
    expect(levelShare(amt, 2, s)).toBe(500n);
    expect(levelShare(amt, 8, s)).toBe(500n);
    expect(levelShare(amt, 9, s)).toBe(0n);
    let total = 0n;
    for (let l = 1; l <= 10; l++) total += levelShare(amt, l, s);
    expect(total).toBe(4500n);
  });

  it('shares round down to whole paise', () => {
    expect(levelShare(1_999n, 1, s)).toBe(39n); // 2% of Rs 19.99
    expect(levelShare(99n, 2, s)).toBe(0n);
  });

  it('5M seller coins = Rs 100', () => {
    expect(sellerCoinsToPaise(5_000_000n, s)).toBe(10_000n);
    expect(sellerCoinsToPaise(49_999n, s)).toBe(99n);
  });

  it('admin values are read and kept in range', () => {
    const c = cashCardSettings({
      cash_card_enabled: 'true',
      cash_card_paid_levels: 15,
      cash_card_level1_pct: '2.5',
      cash_card_other_pct: -1,
      cash_card_start_at: 'not a date',
    });
    expect(c.enabled).toBe(true);
    expect(c.paidLevels).toBe(10);
    expect(c.level1Bps).toBe(250);
    expect(c.otherBps).toBe(0);
    expect(c.startAt).toBeNull();
  });

  it('rupees() reads well', () => {
    expect(rupees(1000n)).toBe('Rs 10');
    expect(rupees(1050n)).toBe('Rs 10.50');
    expect(rupees(12_345_600n)).toBe('Rs 1,23,456');
  });
});
