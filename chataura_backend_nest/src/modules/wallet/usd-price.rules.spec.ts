import { readUsdPricing, usdPriceFromInr, wantsUsdPrices } from './usd-price.rules';

describe('usd price rules', () => {
  const p = { inrPerUsd: 83.5, markupPct: 10 };

  it('converts, adds the markup and rounds up to whole dollars', () => {
    expect(usdPriceFromInr(100, p)).toBe(2); // 1.32
    expect(usdPriceFromInr(850, p)).toBe(12); // 11.20
    expect(usdPriceFromInr(10000, p)).toBe(132); // 131.74
    expect(usdPriceFromInr(10000, { inrPerUsd: 83.5, markupPct: 20 })).toBe(144); // 143.71
  });

  it('an exact dollar stays exact and nothing goes under $1', () => {
    expect(usdPriceFromInr(100, { inrPerUsd: 100, markupPct: 0 })).toBe(1);
    expect(usdPriceFromInr(10, { inrPerUsd: 100, markupPct: 0 })).toBe(1);
  });

  it('reads settings with safe defaults', () => {
    expect(readUsdPricing(null)).toEqual({ inrPerUsd: 83.5, markupPct: 10 });
    expect(readUsdPricing({ inr_per_usd: 88, usd_price_markup_pct: 20 })).toEqual({ inrPerUsd: 88, markupPct: 20 });
    expect(readUsdPricing({ inr_per_usd: 0, usd_price_markup_pct: -5 })).toEqual({ inrPerUsd: 83.5, markupPct: 10 });
  });

  it('only a real foreign country gets dollars', () => {
    expect(wantsUsdPrices('SA')).toBe(true);
    expect(wantsUsdPrices('XX')).toBe(true);
    expect(wantsUsdPrices('IN')).toBe(false);
    expect(wantsUsdPrices('in')).toBe(false);
    expect(wantsUsdPrices(undefined)).toBe(false);
    expect(wantsUsdPrices('')).toBe(false);
  });
});
