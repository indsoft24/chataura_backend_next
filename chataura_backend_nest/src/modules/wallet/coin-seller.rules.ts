/**
 * Offline recharge (coin sellers on WhatsApp): number normalisation + template defaults.
 * Pure functions so they are unit-tested without a database.
 */

export const COIN_SELLER_TEMPLATE_KEY = 'coin_seller_message_template';

export const DEFAULT_COIN_SELLER_TEMPLATE = [
  'Hi, I want to buy {appName} coins.',
  'User ID: {userId}',
  'Name: {userName}',
  'Package: {coins} coins ({price})',
].join('\n');

/** National number rules (after the trunk "0" is removed) for the main markets. */
const KNOWN_COUNTRIES: { code: string; national: RegExp; example: string }[] = [
  { code: '880', national: /^1\d{9}$/, example: '+880 1712 345678' }, // Bangladesh
  { code: '971', national: /^\d{8,9}$/, example: '+971 50 123 4567' }, // UAE
  { code: '91', national: /^[6-9]\d{9}$/, example: '+91 98765 43210' }, // India
];

/**
 * Turns admin input like "+91 098765-43210" or "00971 50 123 4567" into wa.me digits
 * ("919876543210"). Throws a readable message when the number can't be right.
 */
export function normalizeWhatsappNumber(input: unknown): string {
  let raw = String(input ?? '').trim();
  if (raw.startsWith('00')) raw = '+' + raw.slice(2);
  if (!raw.startsWith('+')) {
    throw new Error('Number must start with the country code, e.g. +91, +880, +971');
  }
  if (/[^\d+\s\-().]/.test(raw) || raw.lastIndexOf('+') !== 0) {
    throw new Error('Number can only contain digits, spaces and dashes');
  }
  const digits = raw.replace(/\D/g, '');

  const known = KNOWN_COUNTRIES.find((c) => digits.startsWith(c.code));
  if (known) {
    const national = digits.slice(known.code.length).replace(/^0+/, '');
    if (!known.national.test(national)) {
      throw new Error(`Invalid +${known.code} number. Example: ${known.example}`);
    }
    return known.code + national;
  }

  // E.164: up to 15 digits; country codes never start with 0.
  if (!/^[1-9]\d{7,14}$/.test(digits)) {
    throw new Error('Invalid number: 8–15 digits including the country code');
  }
  return digits;
}

/** Country list from admin input: upper-case ISO codes, de-duplicated; "ALL"/empty = everyone. */
export function normalizeCountries(input: unknown): string[] {
  const list = Array.isArray(input) ? input : String(input ?? '').split(',');
  const codes = list
    .map((c) => String(c).trim().toUpperCase())
    .filter((c) => /^[A-Z]{2,3}$/.test(c));
  return codes.includes('ALL') ? [] : [...new Set(codes)];
}

export function readCoinSellerTemplate(extra: Record<string, unknown> | null | undefined): string {
  const t = extra?.[COIN_SELLER_TEMPLATE_KEY];
  return typeof t === 'string' && t.trim() ? t.slice(0, 1000) : DEFAULT_COIN_SELLER_TEMPLATE;
}

// ── Wholesale packages: only sellers (merchants, role = 'seller') may see or buy them ──

const WHOLESALE_AUDIENCES = new Set(['coin_seller', 'seller', 'reseller', 'authorized_seller']);

export function isWholesaleAudience(audience: string | null | undefined): boolean {
  return WHOLESALE_AUDIENCES.has(String(audience ?? '').trim().toLowerCase());
}

/** Popup-only offer packages (see popup module): never in the normal recharge / cash card lists. */
export const OFFER_AUDIENCE = 'offer';

/** Retail list for everyone; the wholesale list is non-empty only for sellers. */
export function splitPackagesForViewer<T extends { audience: string }>(
  pkgs: T[],
  viewerRole: string | null | undefined,
): { viewer: 'coin_seller' | 'user'; packages: T[]; sellerPackages: T[] } {
  const isSeller = viewerRole === 'seller';
  return {
    viewer: isSeller ? 'coin_seller' : 'user',
    packages: pkgs.filter((p) => !isWholesaleAudience(p.audience) && p.audience !== OFFER_AUDIENCE),
    sellerPackages: isSeller ? pkgs.filter((p) => isWholesaleAudience(p.audience)) : [],
  };
}

// ── Seller history: what a seller bought / got and what they handed out ──

/** Ledger types that make up a seller's coin business. */
export const SELLER_HISTORY_TYPES = ['RECHARGE', 'ADMIN_CREDIT', 'ADMIN_DEBIT', 'SELLER_TRANSFER', 'SVIP_SELLER_GIFT'] as const;

export type SellerHistoryKind = 'purchase' | 'admin_credit' | 'admin_debit' | 'transfer_out' | 'transfer_in' | 'svip_gift';

export function sellerHistoryKind(type: string, coinAmount: bigint): SellerHistoryKind {
  switch (type) {
    case 'RECHARGE':
      return 'purchase';
    case 'ADMIN_CREDIT':
      return 'admin_credit';
    case 'ADMIN_DEBIT':
      return 'admin_debit';
    case 'SVIP_SELLER_GIFT':
      return 'svip_gift';
    default:
      return coinAmount < 0n ? 'transfer_out' : 'transfer_in';
  }
}

/** History filter → which ledger types and which sign. */
export function sellerHistoryFilter(kind: unknown): { types: string[]; sign?: 'in' | 'out' } {
  switch (String(kind ?? '')) {
    case 'in':
      return { types: [...SELLER_HISTORY_TYPES], sign: 'in' };
    case 'out':
      return { types: [...SELLER_HISTORY_TYPES], sign: 'out' };
    case 'purchase':
      return { types: ['RECHARGE'] };
    case 'admin':
      return { types: ['ADMIN_CREDIT', 'ADMIN_DEBIT'] };
    case 'transfer':
      return { types: ['SELLER_TRANSFER'], sign: 'out' };
    case 'svip':
      return { types: ['SVIP_SELLER_GIFT'] };
    default:
      return { types: [...SELLER_HISTORY_TYPES] };
  }
}

export const SALE_CURRENCIES = ['INR', 'BDT', 'AED', 'USD', 'PKR', 'NPR', 'SAR'] as const;

/**
 * Money the seller says they got for a transfer (optional). Returns null when not given;
 * throws a readable message when it is given but wrong.
 */
export function normalizeSalePrice(amount: unknown, currency: unknown): { amount: number; currency: string } | null {
  if (amount === undefined || amount === null || String(amount).trim() === '') return null;
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0 || n > 100_000_000) throw new Error('Money received must be a positive amount');
  const c = String(currency ?? 'INR').trim().toUpperCase();
  if (!(SALE_CURRENCIES as readonly string[]).includes(c)) throw new Error(`Currency must be one of ${SALE_CURRENCIES.join(', ')}`);
  return { amount: Math.round(n * 100) / 100, currency: c };
}

/** "2026-12-01" → that day's start in IST (UTC instant). Invalid → null. */
export function istDayStart(day: unknown): Date | null {
  const s = String(day ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00+05:30`);
  return Number.isNaN(d.getTime()) ? null : d;
}
