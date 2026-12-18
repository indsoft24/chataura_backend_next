import { REFERRAL_TREE_DEPTH, cashCardStartAt } from '../user/referral-tree';

/** Referral cash card settings, from `admin_settings.extra_settings`. A missing key = the default. */
export interface CashCardSettings {
  enabled: boolean;
  startAt: Date | null;
  /** Levels that earn (the tree keeps 10). */
  paidLevels: number;
  /** Shares in basis points (2% = 200). */
  level1Bps: number;
  otherBps: number;
  validDays: number;
  /** Seller transfer → rupees: this many coins = Rs 1. */
  sellerCoinsPerInr: number;
  redeemMinPaise: bigint;
  sellerMinPaise: bigint;
  /** Admin adjust / settle / reverse above this needs the superadmin. */
  adminBigPaise: bigint;
}

export const CASH_CARD_KEYS = {
  enabled: 'cash_card_enabled',
  startAt: 'cash_card_start_at',
  paidLevels: 'cash_card_paid_levels',
  level1Pct: 'cash_card_level1_pct',
  otherPct: 'cash_card_other_pct',
  validDays: 'cash_card_valid_days',
  sellerCoinsPerInr: 'cash_card_seller_coins_per_inr',
  redeemMinInr: 'cash_card_redeem_min_inr',
  sellerMinInr: 'cash_card_seller_min_inr',
  adminBigInr: 'cash_card_admin_big_inr',
} as const;

const num = (v: unknown, def: number, min: number, max: number) => {
  const n =
    typeof v === 'string' && v.trim()
      ? Number(v)
      : typeof v === 'number'
        ? v
        : NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};

export function cashCardSettings(extra: unknown): CashCardSettings {
  const x = (extra as Record<string, unknown> | null) ?? {};
  const k = CASH_CARD_KEYS;
  return {
    enabled: x[k.enabled] === true || x[k.enabled] === 'true',
    startAt: cashCardStartAt(x),
    paidLevels: Math.floor(num(x[k.paidLevels], 8, 0, REFERRAL_TREE_DEPTH)),
    level1Bps: Math.round(num(x[k.level1Pct], 2, 0, 20) * 100),
    otherBps: Math.round(num(x[k.otherPct], 1, 0, 20) * 100),
    validDays: Math.floor(num(x[k.validDays], 7, 1, 365)),
    sellerCoinsPerInr: Math.floor(
      num(x[k.sellerCoinsPerInr], 50_000, 1, 100_000_000),
    ),
    redeemMinPaise: BigInt(
      Math.round(num(x[k.redeemMinInr], 100, 1, 1_000_000) * 100),
    ),
    sellerMinPaise: BigInt(
      Math.round(num(x[k.sellerMinInr], 500, 1, 1_000_000) * 100),
    ),
    adminBigPaise: BigInt(
      Math.round(num(x[k.adminBigInr], 5_000, 1, 10_000_000) * 100),
    ),
  };
}

/** Settings as stored and as the admin panel shows them (rupees / percent, not paise / bps). */
export function cashCardSettingsForApi(
  s: CashCardSettings,
): Record<string, string | number | boolean | null> {
  const k = CASH_CARD_KEYS;
  return {
    [k.enabled]: s.enabled,
    [k.startAt]: s.startAt?.toISOString() ?? null,
    [k.paidLevels]: s.paidLevels,
    [k.level1Pct]: s.level1Bps / 100,
    [k.otherPct]: s.otherBps / 100,
    [k.validDays]: s.validDays,
    [k.sellerCoinsPerInr]: s.sellerCoinsPerInr,
    [k.redeemMinInr]: Number(s.redeemMinPaise) / 100,
    [k.sellerMinInr]: Number(s.sellerMinPaise) / 100,
    [k.adminBigInr]: Number(s.adminBigPaise) / 100,
  };
}

/** A level's share of a recharge, rounded down to whole paise. */
export function levelShare(
  amountPaise: bigint,
  level: number,
  s: CashCardSettings,
): bigint {
  if (level < 1 || level > s.paidLevels) return 0n;
  const bps = level === 1 ? s.level1Bps : s.otherBps;
  return (amountPaise * BigInt(bps)) / 10_000n;
}

/** Rupee value (paise) of coins a seller sent: 5,000,000 coins at 50,000 per rupee = Rs 100. */
export function sellerCoinsToPaise(coins: bigint, s: CashCardSettings): bigint {
  return (coins * 100n) / BigInt(s.sellerCoinsPerInr);
}

/** "Rs 10.50" / "Rs 10" for pushes and history. */
export function rupees(paise: bigint): string {
  const neg = paise < 0n;
  const p = neg ? -paise : paise;
  const r = p / 100n;
  const c = p % 100n;
  return `${neg ? '-' : ''}Rs ${r.toLocaleString('en-IN')}${c ? `.${c.toString().padStart(2, '0')}` : ''}`;
}

/** Why a recharge paid nobody (kept on its `cash_card_sources` row). */
export type CashCardSkip =
  | 'refunded'
  | 'not_razorpay'
  | 'not_inr'
  | 'no_purchase'
  | 'not_seller'
  | 'payer_seller'
  | 'zero_amount'
  | 'no_upline'
  | 'nobody_eligible';
