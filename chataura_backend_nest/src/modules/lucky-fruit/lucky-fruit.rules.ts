import { randomInt } from 'crypto';
import { withWeights } from '../game/game.constants';

/** Lucky Fruit: pure rules. The phone only shows what the server decided. */
export const LF_KEYS = {
  enabled: 'lucky_fruit_enabled',
  weights: 'lucky_fruit_weights',
  maxRoundBet: 'lucky_fruit_max_round_bet',
  chestRewards: 'lucky_fruit_chest_rewards',
} as const;

/**
 * Perimeter order, clockwise. multiplier 0 = bonus tile (cannot be bet on).
 * Weights out of ~1,000,000; every fruit returns ~97.3–97.8%. Lucky / Super Lucky: ~1 in 2,270 rounds (about once a day).
 */
export const LF_ITEMS: Record<string, { multiplier: number; weight: number }> = {
  orange: { multiplier: 5, weight: 194_300 },
  lemon: { multiplier: 5, weight: 194_300 },
  grape: { multiplier: 5, weight: 194_300 },
  cherry: { multiplier: 5, weight: 194_300 },
  super_lucky: { multiplier: 0, weight: 140 },
  apple: { multiplier: 10, weight: 97_150 },
  watermelon: { multiplier: 15, weight: 64_767 },
  mango: { multiplier: 25, weight: 38_860 },
  strawberry: { multiplier: 45, weight: 21_589 },
  lucky: { multiplier: 0, weight: 300 },
};
/** Most a player may get back (%), fruit odds plus daily chests. */
export const LF_MAX_RETURN_PCT = 98;
export const LF_FRUITS = Object.keys(LF_ITEMS).filter((k) => LF_ITEMS[k].multiplier > 0);
/** Lucky lights the four 5x fruits (top row), Super Lucky the bottom row; each lit fruit pays its full multiplier. */
export const LF_BONUS_FRUITS: Record<string, string[]> = {
  lucky: ['orange', 'lemon', 'grape', 'cherry'],
  super_lucky: ['apple', 'watermelon', 'mango', 'strawberry'],
};
/** Lucky + Super Lucky together, at most this many per IST day (may be none). */
export const LF_BONUS_DAILY_MAX = 2;

export const LF_CHIPS = [1_000, 5_000, 10_000, 50_000, 100_000] as const;
export const LF_CHEST_TARGETS = [5_000_000, 50_000_000, 250_000_000, 500_000_000, 2_500_000_000] as const;
export const LF_BETTING_SECONDS = 30;
/** Spin (~5 s) + showdown (~2.5 s) on the phone, then the next round opens. */
export const LF_RESULT_SECONDS = 8;
/** Bets stop 1.5 s before the close; the phone stops them when the timer shows 2, so the last bettable second is 3. */
export const LF_CLOSE_GUARD_MS = 1500;

export type LuckyFruitSettings = {
  enabled: boolean;
  weights: Record<string, number>;
  maxRoundBet: number;
  chestRewards: number[];
};

export const LF_DEFAULTS = {
  maxRoundBet: 10_000_000,
  chestRewards: [0, 0, 0, 0, 0],
};

export function validChestRewards(v: unknown): v is number[] {
  return (
    Array.isArray(v) &&
    v.length === LF_CHEST_TARGETS.length &&
    v.every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000_000)
  );
}

export function validWeights(v: unknown): v is Record<string, number> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(LF_ITEMS);
  return (
    Object.keys(o).length === keys.length &&
    keys.every((k) => typeof o[k] === 'number' && Number.isInteger(o[k]) && (o[k] as number) >= 1 && (o[k] as number) <= 10_000_000)
  );
}

export function readSettings(extra: Record<string, unknown> | null | undefined): LuckyFruitSettings {
  const e = extra ?? {};
  const odds = withWeights(LF_ITEMS, e[LF_KEYS.weights]);
  const max = Number(e[LF_KEYS.maxRoundBet]);
  const s = {
    enabled: e[LF_KEYS.enabled] === true,
    weights: Object.fromEntries(Object.entries(odds).map(([k, v]) => [k, v.weight])),
    maxRoundBet: Number.isSafeInteger(max) && max >= 1000 && max <= 1_000_000_000 ? max : LF_DEFAULTS.maxRoundBet,
    chestRewards: validChestRewards(e[LF_KEYS.chestRewards]) ? (e[LF_KEYS.chestRewards] as number[]) : LF_DEFAULTS.chestRewards,
  };
  // Saved odds that pay back over the cap (e.g. the old 16%-bonus odds): fall back to the built-in ones rather than pay out too much.
  if (returnError(s)) {
    s.weights = Object.fromEntries(Object.entries(LF_ITEMS).map(([k, v]) => [k, v.weight]));
    if (returnError(s)) s.chestRewards = LF_DEFAULTS.chestRewards;
  }
  return s;
}

/** Extra % a player gets back from the daily chests at the worst point (just reaching a target). */
export function chestReturnPct(chestRewards: number[]): number {
  let sum = 0;
  return Math.max(...LF_CHEST_TARGETS.map((t, i) => ((sum += chestRewards[i]) / t) * 100));
}

/** Why these settings pay back too much, or null. */
export function returnError(s: Pick<LuckyFruitSettings, 'weights' | 'chestRewards'>): string | null {
  const fruit = Math.max(...Object.values(rtpByFruit(s)));
  const total = fruit + chestReturnPct(s.chestRewards);
  if (total <= LF_MAX_RETURN_PCT) return null;
  return `Players would get back ${total.toFixed(1)}% (fruit ${fruit.toFixed(1)}% + chests ${(total - fruit).toFixed(1)}%); keep it at ${LF_MAX_RETURN_PCT}% or less`;
}

export function settingsForApi(s: LuckyFruitSettings) {
  return {
    [LF_KEYS.enabled]: s.enabled,
    [LF_KEYS.weights]: s.weights,
    [LF_KEYS.maxRoundBet]: s.maxRoundBet,
    [LF_KEYS.chestRewards]: s.chestRewards,
  };
}

/** Rounds in a day: 30 s betting + 8 s result. */
const LF_ROUNDS_PER_DAY = 86_400 / (LF_BETTING_SECONDS + LF_RESULT_SECONDS);

/**
 * Long-run payout share (%) when a player backs one fruit every round. Past the daily cap a bonus draw is
 * redrawn among the fruits, so fruit odds count over the fruits alone and a bonus tile at most the cap.
 */
export function rtpByFruit(s: Pick<LuckyFruitSettings, 'weights'>): Record<string, number> {
  const total = Object.values(s.weights).reduce((a, b) => a + b, 0);
  const fruitTotal = LF_FRUITS.reduce((a, f) => a + s.weights[f], 0);
  return Object.fromEntries(
    LF_FRUITS.map((f) => {
      const m = LF_ITEMS[f].multiplier;
      const bonus = Object.entries(LF_BONUS_FRUITS)
        .filter(([, lit]) => lit.includes(f))
        .reduce((a, [b]) => a + Math.min(s.weights[b] / total, LF_BONUS_DAILY_MAX / LF_ROUNDS_PER_DAY), 0);
      return [f, Math.round(((s.weights[f] / fruitTotal) * m + bonus * m) * 10_000) / 100];
    }),
  );
}

export function drawWinner(weights: Record<string, number>): string {
  const entries = Object.entries(weights);
  let roll = randomInt(entries.reduce((a, [, w]) => a + w, 0));
  for (const [k, w] of entries) {
    roll -= w;
    if (roll < 0) return k;
  }
  return entries[0][0];
}

/** The round's draw: once today's Lucky / Super Lucky cap is used up, only fruits can win. */
export function drawRound(weights: Record<string, number>, bonusToday: number): string {
  if (bonusToday < LF_BONUS_DAILY_MAX) return drawWinner(weights);
  return drawWinner(Object.fromEntries(Object.entries(weights).filter(([k]) => !LF_BONUS_FRUITS[k])));
}

/** What one bet pays once the round is decided: the winning fruit, or a fruit lit by Lucky / Super Lucky, pays its multiplier. */
export function betPayout(item: string, amount: bigint, winner: string): bigint {
  const m = BigInt(LF_ITEMS[item]?.multiplier ?? 0);
  if (m === 0n) return 0n;
  return item === winner || LF_BONUS_FRUITS[winner]?.includes(item) ? amount * m : 0n;
}

const IST_OFFSET_MS = 330 * 60_000;
export function istDay(now = Date.now()): string {
  return new Date(now + IST_OFFSET_MS).toISOString().slice(0, 10);
}
export function istMidnight(now = Date.now()): Date {
  return new Date(Math.floor((now + IST_OFFSET_MS) / 86_400_000) * 86_400_000 - IST_OFFSET_MS);
}
