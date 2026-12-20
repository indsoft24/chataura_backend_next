/**
 * In-app popups (recharge offer / picture banner) shown when the app opens. Pure rules, no DB.
 * Settings live in `admin_settings.extra_settings`; a missing key = the default below. Ships off.
 */

export const POPUP_KEYS = {
  enabled: 'app_popups_enabled',
  cooldownMinutes: 'popup_cooldown_minutes',
  maxPerDay: 'popup_max_per_day',
  lowBalanceCoins: 'popup_low_balance_coins',
  pauseAfterPurchaseHours: 'popup_pause_after_purchase_hours',
} as const;

export interface PopupSettings {
  enabled: boolean;
  /** After a popup shows (closed or not), none for this long. */
  cooldownMinutes: number;
  /** Most popups one user sees in an IST day. */
  maxPerDay: number;
  /** Wallet below this = "low balance" audience (Rs 100 = 5M coins). */
  lowBalanceCoins: number;
  /** After a real recharge, no recharge-offer popup for this long. */
  pauseAfterPurchaseHours: number;
}

export const POPUP_TYPES = ['recharge_offer', 'image'] as const;
export const POPUP_AUDIENCES = ['all', 'low_balance', 'never_recharged', 'recharged'] as const;
export const OFFER_ITEM_TYPES = ['frame', 'entry_bar'] as const;
export type PopupType = (typeof POPUP_TYPES)[number];
export type PopupAudience = (typeof POPUP_AUDIENCES)[number];
export type OfferItemType = (typeof OFFER_ITEM_TYPES)[number];

const num = (v: unknown, def: number, min: number, max: number) => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : def;
};

export function popupSettings(extra: unknown): PopupSettings {
  const e = (extra && typeof extra === 'object' ? extra : {}) as Record<string, unknown>;
  const on = e[POPUP_KEYS.enabled];
  return {
    enabled: on === true || on === 'true' || on === 1 || on === '1',
    cooldownMinutes: num(e[POPUP_KEYS.cooldownMinutes], 60, 0, 7 * 24 * 60),
    maxPerDay: num(e[POPUP_KEYS.maxPerDay], 4, 0, 50),
    lowBalanceCoins: num(e[POPUP_KEYS.lowBalanceCoins], 5_000_000, 0, 1e12),
    pauseAfterPurchaseHours: num(e[POPUP_KEYS.pauseAfterPurchaseHours], 24, 0, 24 * 30),
  };
}

/** Start of the current IST day (UTC+5:30), as a UTC instant. */
export function istDayStart(now: Date): Date {
  const IST = 330 * 60_000;
  const d = new Date(now.getTime() + IST);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - IST);
}

export interface Viewer {
  balance: bigint;
  paidCount: number;
  lastPaidAt: Date | null;
  shownToday: number;
  lastShownAt: Date | null;
}

/** May this user get any popup right now? (frequency only; audience is per popup) */
export function mayShowAny(s: PopupSettings, v: Viewer, now: Date): boolean {
  if (!s.enabled || s.maxPerDay <= 0) return false;
  if (v.shownToday >= s.maxPerDay) return false;
  if (v.lastShownAt && now.getTime() - v.lastShownAt.getTime() < s.cooldownMinutes * 60_000) return false;
  return true;
}

export function audienceMatches(audience: string, s: PopupSettings, v: Viewer): boolean {
  switch (audience) {
    case 'all':
      return true;
    case 'low_balance':
      return v.balance < BigInt(s.lowBalanceCoins);
    case 'never_recharged':
      return v.paidCount === 0;
    case 'recharged':
      return v.paidCount > 0;
    default:
      return false;
  }
}

/** A recharge-offer popup waits after a real recharge, so a buyer is not asked again at once. */
export function offerPaused(s: PopupSettings, v: Viewer, now: Date): boolean {
  return !!v.lastPaidAt && now.getTime() - v.lastPaidAt.getTime() < s.pauseAfterPurchaseHours * 3_600_000;
}

export interface OfferItem {
  type: OfferItemType;
  id: number;
  days: number;
}

/** Admin input -> clean item list (unknown types, bad ids or days dropped). */
export function parseOfferItems(raw: unknown): OfferItem[] {
  if (!Array.isArray(raw)) return [];
  const out: OfferItem[] = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    const type = String(o.type ?? '') as OfferItemType;
    const id = Number(o.id);
    const days = Number(o.days);
    if (!OFFER_ITEM_TYPES.includes(type)) continue;
    if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(days) || days <= 0 || days > 3650) continue;
    out.push({ type, id, days });
  }
  return out.slice(0, 6);
}

/** "90% off" from price vs original price; 0 when there is no real discount. */
export function percentOff(price: number, original: number | null): number {
  if (!original || original <= price || original <= 0) return 0;
  return Math.floor(((original - price) / original) * 100);
}
