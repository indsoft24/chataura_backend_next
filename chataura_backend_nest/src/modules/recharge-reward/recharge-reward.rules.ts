/**
 * Recharge rewards: a free frame on the first recharge of Rs X+, a free entry bar (video) on every
 * single recharge of Rs Y+. Razorpay and coin-seller recharges both count; one that SVIP used counts
 * for nothing. Settings live in `admin_settings.extra_settings`; a missing key = the default.
 */

export const RECHARGE_REWARD_KEYS = {
  enabled: 'recharge_reward_enabled',
  /** Set by the server each time the switch goes on: older recharges never pay, older payers are not "first". */
  startAt: 'recharge_reward_start_at',
  firstMinInr: 'recharge_reward_first_min_inr',
  firstFrameId: 'recharge_reward_first_frame_id',
  firstDays: 'recharge_reward_first_days',
  bigMinInr: 'recharge_reward_big_min_inr',
  bigEntryBarId: 'recharge_reward_big_entry_bar_id',
  bigDays: 'recharge_reward_big_days',
  sellerCoinsPerInr: 'recharge_reward_seller_coins_per_inr',
} as const;

export interface RechargeRewardSettings {
  enabled: boolean;
  startAt: Date | null;
  firstMinInr: number;
  firstFrameId: bigint | null;
  firstDays: number;
  bigMinInr: number;
  bigEntryBarId: bigint | null;
  bigDays: number;
  /** Coin-seller transfer → rupees: this many coins = Rs 1 (50,000 = 5M coins for Rs 100). */
  sellerCoinsPerInr: number;
}

const num = (v: unknown, def: number, min: number, max: number) => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};

const id = (v: unknown): bigint | null => {
  const s = typeof v === 'number' || typeof v === 'string' ? String(v).trim() : '';
  return /^\d{1,18}$/.test(s) && s !== '0' ? BigInt(s) : null;
};

export function rechargeRewardSettings(extra: unknown): RechargeRewardSettings {
  const x = (extra as Record<string, unknown> | null) ?? {};
  const k = RECHARGE_REWARD_KEYS;
  const start = typeof x[k.startAt] === 'string' ? new Date(x[k.startAt] as string) : null;
  return {
    enabled: x[k.enabled] === true || x[k.enabled] === 'true',
    startAt: start && !Number.isNaN(start.getTime()) ? start : null,
    firstMinInr: num(x[k.firstMinInr], 100, 1, 1_000_000),
    firstFrameId: id(x[k.firstFrameId]),
    firstDays: Math.floor(num(x[k.firstDays], 7, 1, 365)),
    bigMinInr: num(x[k.bigMinInr], 500, 1, 1_000_000),
    bigEntryBarId: id(x[k.bigEntryBarId]),
    bigDays: Math.floor(num(x[k.bigDays], 7, 1, 365)),
    sellerCoinsPerInr: Math.floor(num(x[k.sellerCoinsPerInr], 50_000, 1, 100_000_000)),
  };
}

/** What one recharge earns. `firstEligible`: never had the first-recharge frame and no recharge before start. */
export function rewardFor(
  s: RechargeRewardSettings,
  lot: { amountInr: number; svipUsed: boolean; firstEligible: boolean },
): { frame: boolean; entryBar: boolean } {
  if (lot.svipUsed) return { frame: false, entryBar: false };
  return {
    frame: !!s.firstFrameId && lot.firstEligible && lot.amountInr >= s.firstMinInr,
    entryBar: !!s.bigEntryBarId && lot.amountInr >= s.bigMinInr,
  };
}

const DAY_MS = 86_400_000;

/** A reward adds days to what is left (or starts now). */
export function extendFrom(current: Date | null, now: Date, days: number): Date {
  const from = current && current > now ? current : now;
  return new Date(from.getTime() + days * DAY_MS);
}

/** Refund: take back exactly the days the reward added. */
export function shortenBy(current: Date, days: number): Date {
  return new Date(current.getTime() - days * DAY_MS);
}
