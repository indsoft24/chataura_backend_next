import { createHash, createHmac, randomBytes } from 'crypto';

/** Sky Rocket (crash game): pure rules. The server fixes the crash point when the round is created; the phone only shows it. */
export const SR_KEYS = {
  enabled: 'sky_rocket_enabled',
  houseEdgePct: 'sky_rocket_house_edge_pct',
  maxBet: 'sky_rocket_max_bet',
  chips: 'sky_rocket_chips',
} as const;

export const SR_BETTING_SECONDS = 10;
/** Time the crashed screen stays before the next round opens. */
export const SR_RESULT_SECONDS = 4;
/** Betting closes this long before take-off (a tap in flight must not land after the start). */
export const SR_CLOSE_GUARD_MS = 800;
/** Multiplier = e^(GROWTH * seconds): 2x after ~6.9 s, 10x after ~23 s. */
export const SR_GROWTH = 0.1;
/** shortcut: crash point capped at 100x (a cap only lowers what players can win), raise when admins ask for bigger. */
export const SR_MAX_X100 = 10_000;

export const SR_DEFAULTS = { houseEdgePct: 10, maxBet: 10_000_000, chips: [1_000, 5_000, 10_000, 50_000] };
export const SR_MIN_EDGE = 10;

export type SkyRocketSettings = { enabled: boolean; houseEdgePct: number; maxBet: number; chips: number[] };

export const validEdge = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= SR_MIN_EDGE && (v as number) <= 50;
export const validMaxBet = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 1000 && (v as number) <= 1_000_000_000;
export const validChips = (v: unknown): v is number[] =>
  Array.isArray(v) && v.length === 4 && v.every((n, i) => Number.isSafeInteger(n) && n >= 100 && n <= 100_000_000 && (i === 0 || n > v[i - 1]));

export function readSettings(extra: Record<string, unknown> | null | undefined): SkyRocketSettings {
  const e = extra ?? {};
  const chips = validChips(e[SR_KEYS.chips]) ? (e[SR_KEYS.chips] as number[]) : SR_DEFAULTS.chips;
  const max = validMaxBet(e[SR_KEYS.maxBet]) ? (e[SR_KEYS.maxBet] as number) : SR_DEFAULTS.maxBet;
  return {
    enabled: e[SR_KEYS.enabled] === true,
    houseEdgePct: validEdge(e[SR_KEYS.houseEdgePct]) ? (e[SR_KEYS.houseEdgePct] as number) : SR_DEFAULTS.houseEdgePct,
    maxBet: max,
    chips,
  };
}

export function settingsForApi(s: SkyRocketSettings) {
  return { [SR_KEYS.enabled]: s.enabled, [SR_KEYS.houseEdgePct]: s.houseEdgePct, [SR_KEYS.maxBet]: s.maxBet, [SR_KEYS.chips]: s.chips };
}

// ---- provably fair crash point ----
export const newSeed = () => randomBytes(32).toString('hex');
export const seedHash = (seed: string) => createHash('sha256').update(seed).digest('hex');

/**
 * Crash multiplier x100 from a seed. u is uniform in [0,1); crash = (1 - edge) / (1 - u), so
 * P(crash >= m) = (1 - edge) / m for every m >= 1 and cashing out at any m returns exactly (1 - edge) on average.
 * Below 1.00 the round crashes at once (that is the house edge's instant-crash share). Anyone can recompute it from the
 * seed that is revealed after the round (its sha256 was shown before).
 */
export function crashX100(seed: string, edgePct: number): number {
  const h = parseInt(createHmac('sha256', seed).update('sky_rocket').digest('hex').slice(0, 13), 16);
  const e = 2 ** 52;
  const x = Math.floor(((100 - edgePct) * e) / (e - h));
  return Math.min(SR_MAX_X100, Math.max(100, x));
}

/** Multiplier x100 `ms` after take-off, rounded down. */
export const multiplierX100 = (ms: number) => Math.max(100, Math.floor(100 * Math.exp((SR_GROWTH * ms) / 1000) + 1e-9));
/** Milliseconds from take-off until the multiplier reaches `x100`. */
export const flightMs = (x100: number) => Math.ceil((Math.log(x100 / 100) / SR_GROWTH) * 1000);
export const cashoutPayout = (amount: bigint, x100: number) => (amount * BigInt(x100)) / 100n;
