export const BETTING_SECONDS = 30;

export const GREEDY_ITEMS: Record<
  string,
  { multiplier: number; weight: number }
> = {
  // Every item returns ~97.2%: the most these multipliers allow (every slot pays, sum of 1/x = 1.029).
  // shortcut: a 10% edge needs lower multipliers, and the app hard-codes them; change both together.
  chicken: { multiplier: 45, weight: 216 },
  cow: { multiplier: 25, weight: 389 },
  crab: { multiplier: 15, weight: 648 },
  fish: { multiplier: 10, weight: 971 },
  carrot: { multiplier: 5, weight: 1944 },
  tomato: { multiplier: 5, weight: 1944 },
  corn: { multiplier: 5, weight: 1944 },
  chilli: { multiplier: 5, weight: 1944 },
};

export const GREEDY_SALAD = ['carrot', 'tomato', 'corn', 'chilli'];
export const GREEDY_FEAST = ['chicken', 'cow', 'crab', 'fish'];
export const GREEDY_MIN = 10_000;
export const GREEDY_MAX = 10_000_000;

export const LUCKY77_OPTIONS: Record<
  string,
  { multiplier: number; weight: number }
> = {
  // 77 lands in 11% of rounds (returns 88%); each fruit 44.5% (returns 89%): house keeps 11%+.
  lucky_77: { multiplier: 8, weight: 1100 },
  watermelon: { multiplier: 2, weight: 4450 },
  plum: { multiplier: 2, weight: 4450 },
};

/** Even-money options; a user may back at most one of them per round. */
export const LUCKY77_FRUITS: readonly string[] = ['watermelon', 'plum'];

/**
 * Allowed per-round combinations: a single fruit, lucky_77, or one fruit + lucky_77.
 * Backing both fruits hedges the even-money options (88% chance of a return) and
 * was being exploited, so it is rejected. Returns an error code, or null if allowed.
 */
export function lucky77ComboError(
  existingOptions: Iterable<string>,
  option: string,
): 'FRUIT_CONFLICT' | null {
  const options = new Set(existingOptions);
  options.add(option);
  let fruits = 0;
  for (const o of options) if (LUCKY77_FRUITS.includes(o)) fruits++;
  return fruits > 1 ? 'FRUIT_CONFLICT' : null;
}

export const LUCKY77_MIN = 50_000;
export const LUCKY77_MAX = 10_000_000;

export function pickWeighted(
  weights: Record<string, { weight: number }>,
): string {
  const entries = Object.entries(weights);
  const total = entries.reduce((s, [, v]) => s + v.weight, 0);
  let roll = Math.floor(Math.random() * total);
  for (const [key, v] of entries) {
    roll -= v.weight;
    if (roll < 0) return key;
  }
  return entries[0][0];
}

/** admin_settings.extra_settings keys: { item: weight } for every item of the game. */
export const GAME_WEIGHT_KEYS = { greedy: 'greedy_weights', lucky77: 'lucky77_weights' } as const;

/** Highest long-run return (0..1) of backing one item every round. */
export function maxReturn(odds: Record<string, { multiplier: number; weight: number }>): number {
  const total = Object.values(odds).reduce((s, v) => s + v.weight, 0);
  return Math.max(...Object.values(odds).map((v) => (v.weight / total) * v.multiplier));
}

/** Database odds may never pay back more than this (or the built-in odds, if those are higher). */
export const MAX_RETURN = 0.9;

/**
 * Built-in odds with the weights replaced by the database ones. Multipliers never change (the app shows them).
 * Anything not exactly "every item, weight a whole number 1..10,000,000" is ignored, so a bad entry can't break a round;
 * so is an override that would pay back more than MAX_RETURN on any item.
 */
export function withWeights<T extends Record<string, { multiplier: number; weight: number }>>(
  base: T,
  override: unknown,
): T {
  if (!override || typeof override !== 'object' || Array.isArray(override)) return base;
  const o = override as Record<string, unknown>;
  const keys = Object.keys(base);
  if (Object.keys(o).length !== keys.length) return base;
  const out: Record<string, { multiplier: number; weight: number }> = {};
  for (const k of keys) {
    const w = o[k];
    if (typeof w !== 'number' || !Number.isInteger(w) || w < 1 || w > 10_000_000) return base;
    out[k] = { multiplier: base[k].multiplier, weight: w };
  }
  if (maxReturn(out) > Math.max(MAX_RETURN, maxReturn(base))) return base;
  return out as T;
}

export function secondsRemaining(endsAt: Date): number {
  return Math.max(0, Math.ceil((endsAt.getTime() - Date.now()) / 1000));
}

/** Greedy games on one engine: each has its own round loop, bets, results, history and ledger refs. */
export const GREEDY_GAMES = {
  greedy: { label: 'Greedy', switchKey: 'greedy_enabled', defaultOn: true },
  greedy_xmas: { label: 'Greedy Christmas', switchKey: 'greedy_christmas_enabled', defaultOn: false },
} as const;
export type GreedyGame = keyof typeof GREEDY_GAMES;

/** `?game=xmas` picks Christmas; anything else (old apps send nothing) is classic. */
export function greedyGameOf(q: unknown): GreedyGame {
  return q === 'xmas' ? 'greedy_xmas' : 'greedy';
}

/** A missing switch = the game's default (classic on, Christmas off). */
export function greedyOn(game: GreedyGame, extra: Record<string, unknown> | null | undefined): boolean {
  const v = extra?.[GREEDY_GAMES[game].switchKey];
  return GREEDY_GAMES[game].defaultOn ? v !== false : v === true;
}
