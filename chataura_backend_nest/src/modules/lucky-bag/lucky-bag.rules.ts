export const LUCKY_BAG_ENABLED_KEY = 'lucky_bag_enabled';
export const LUCKY_BAG_MIN_COINS = 1_000;
export const LUCKY_BAG_MAX_COINS = 100_000_000;
export const LUCKY_BAG_MIN_SLOTS = 1;
export const LUCKY_BAG_MAX_SLOTS = 200;
/** Every share must be worth at least this on average. */
export const LUCKY_BAG_MIN_PER_SLOT = 100;
export const LUCKY_BAG_MIN_MINUTES = 1;
export const LUCKY_BAG_MAX_MINUTES = 60;
/** Part of every bag that always goes back to the creator (picked per bag, hidden). */
export const LUCKY_BAG_KEEP_MIN_PCT = 20;
export const LUCKY_BAG_KEEP_MAX_PCT = 25;
/** Gifts in the room within this window before a tap raise that person's share. */
/** How long before the end the "bursting soon" banner goes out. */
export const LUCKY_BAG_SOON_MS = 10_000;
export const LUCKY_BAG_GIFT_WINDOW_MS = 24 * 60 * 60_000;

export type BagInput = { coins: number; slots: number; minutes: number };

/** null = fine, else the error code. */
export function validateBag(b: BagInput): string | null {
  const int = (n: unknown) => typeof n === 'number' && Number.isInteger(n);
  if (!int(b.coins) || b.coins < LUCKY_BAG_MIN_COINS || b.coins > LUCKY_BAG_MAX_COINS) return 'BAD_COINS';
  if (!int(b.slots) || b.slots < LUCKY_BAG_MIN_SLOTS || b.slots > LUCKY_BAG_MAX_SLOTS) return 'BAD_SLOTS';
  if (b.coins < b.slots * LUCKY_BAG_MIN_PER_SLOT) return 'TOO_LITTLE_PER_SLOT';
  if (!int(b.minutes) || b.minutes < LUCKY_BAG_MIN_MINUTES || b.minutes > LUCKY_BAG_MAX_MINUTES) return 'BAD_MINUTES';
  return null;
}

/** What the claims may pay in all; `rand` in [0, 1) picks the kept-back percent. */
export function payoutBudget(total: bigint, rand: number): bigint {
  const span = LUCKY_BAG_KEEP_MAX_PCT - LUCKY_BAG_KEEP_MIN_PCT + 1;
  const keepPct = LUCKY_BAG_KEEP_MIN_PCT + Math.min(span - 1, Math.floor(rand * span));
  return (total * BigInt(100 - keepPct)) / 100n;
}

/**
 * One tap's share. `remaining` = budget not yet paid, `slotsLeft` includes this tap.
 * A non-gifter gets 50–100% of a fair share; gifting a fair share or more doubles that (up to 200%).
 * The last tap takes what is left, so a full bag always pays exactly the budget.
 */
export function claimAmount(remaining: bigint, slotsLeft: number, giftCoins: bigint, rand: number): bigint {
  if (remaining <= 0n || slotsLeft <= 0) return 0n;
  if (slotsLeft === 1) return remaining;
  const base = Number(remaining) / slotsLeft;
  const weight = 1 + Math.min(1, Number(giftCoins) / base);
  const raw = BigInt(Math.floor(base * (0.5 + 0.5 * rand) * weight));
  const max = remaining - BigInt(slotsLeft - 1); // leave at least 1 coin for every later tap
  if (max < 1n) return remaining > 0n ? 1n : 0n;
  return raw < 1n ? 1n : raw > max ? max : raw;
}

export type LuckyBagEvent = {
  bag_id: string;
  /** active | full | expired */
  state: string;
  creator_id: number;
  creator_name: string;
  creator_avatar: string | null;
  total_coins: number;
  slots: number;
  claim_count: number;
  expires_at_ms: number;
  now_ms: number;
  /** Set on a claim event: who just took how much. */
  claimer_id?: number;
  claimer_name?: string;
  claim_coins?: number;
  /** Set when the bag ends with takers: everyone who got coins, biggest first (the room's finale list). */
  winners?: { id: number; name: string; avatar: string | null; coins: number }[];
};

export function bagState(b: { endedAt: Date | null; claimCount: number; slots: number }): string {
  if (!b.endedAt) return 'active';
  return b.claimCount >= b.slots ? 'full' : 'expired';
}

export function luckyBagCommand(event: LuckyBagEvent): string {
  return `CMD:LUCKYBAG:${JSON.stringify(event)}`;
}

export type BagAdd = { coins: number; slots: number; minutes: number };

/**
 * The creator tops up an open bag: more coins, more people, more time (never less).
 * null = fine, else the error code. `msLeft` = time the bag still has.
 */
export function validateAdd(
  bag: { totalCoins: bigint; slots: number },
  add: BagAdd,
  msLeft: number,
): string | null {
  const int = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 0;
  if (!int(add.coins) || !int(add.slots) || !int(add.minutes)) return 'BAD_ADD';
  if (add.coins + add.slots + add.minutes === 0) return 'NOTHING_TO_ADD';
  if (add.coins > 0 && add.coins < LUCKY_BAG_MIN_PER_SLOT) return 'BAD_COINS';
  const total = Number(bag.totalCoins) + add.coins;
  const slots = bag.slots + add.slots;
  if (total > LUCKY_BAG_MAX_COINS) return 'BAD_COINS';
  if (slots > LUCKY_BAG_MAX_SLOTS) return 'BAD_SLOTS';
  if (total < slots * LUCKY_BAG_MIN_PER_SLOT) return 'TOO_LITTLE_PER_SLOT';
  if (msLeft + add.minutes * 60_000 > LUCKY_BAG_MAX_MINUTES * 60_000) return 'BAD_MINUTES';
  return null;
}
