/** Packs are priced in rupees; buyers outside India who pick USD pay this whole-dollar price instead. */
export type UsdPricing = { inrPerUsd: number; markupPct: number };

export const USD_RATE_KEY = 'inr_per_usd';
export const USD_MARKUP_KEY = 'usd_price_markup_pct';
const DEFAULT_RATE = 83.5;
const DEFAULT_MARKUP = 10;

export function readUsdPricing(extra: unknown): UsdPricing {
  const e = (extra ?? {}) as Record<string, unknown>;
  const rate = Number(e[USD_RATE_KEY] ?? DEFAULT_RATE);
  const markup = Number(e[USD_MARKUP_KEY] ?? DEFAULT_MARKUP);
  return {
    inrPerUsd: Number.isFinite(rate) && rate > 0 ? rate : DEFAULT_RATE,
    markupPct: Number.isFinite(markup) && markup >= 0 && markup <= 100 ? markup : DEFAULT_MARKUP,
  };
}

/** Rupees -> dollars plus the markup, always rounded up to a whole dollar (never below $1). */
export function usdPriceFromInr(inr: number, p: UsdPricing): number {
  // Round to cents first so float noise (e.g. 2.0000000001) never adds a dollar.
  const cents = Math.round((inr / p.inrPerUsd) * (1 + p.markupPct / 100) * 100);
  return Math.max(1, Math.ceil(cents / 100));
}

/** Only an explicit country outside India gets dollar prices; a missing country stays in rupees. */
export function wantsUsdPrices(country?: string): boolean {
  const c = (country ?? '').trim().toUpperCase();
  return c !== '' && c !== 'IN' && c !== 'IND' && c !== 'INDIA';
}
