import { randomInt } from 'crypto';
import { withWeights } from '../game/game.constants';

/** Lucky Fruit: pure rules. The phone only shows what the server decided. */
export const LF_KEYS = {
  enabled: 'lucky_fruit_enabled',
  weights: 'lucky_fruit_weights',
  maxRoundBet: 'lucky_fruit_max_round_bet',
  chestRewards: 'lucky_fruit_chest_rewards',
  houseEdgePct: 'lucky_fruit_house_edge_pct',
} as const;

/**
 * Perimeter order, clockwise. multiplier 0 = bonus tile (cannot be bet on).
 * Base odds (relative weights): 5x fruits ~17% each, Apple 8.5%, Watermelon 5.5%, Mango 3.3%, Strawberry 1.8%,
 * Lucky 1.2%, Super Lucky 0.25%. The pool (resolveRound) keeps the house edge; these only shape what lands.
 */
export const LF_ITEMS: Record<string, { multiplier: number; weight: number }> = {
  orange: { multiplier: 5, weight: 170_000 },
  lemon: { multiplier: 5, weight: 170_000 },
  grape: { multiplier: 5, weight: 170_000 },
  cherry: { multiplier: 5, weight: 170_000 },
  super_lucky: { multiplier: 0, weight: 2_500 },
  apple: { multiplier: 10, weight: 85_000 },
  watermelon: { multiplier: 15, weight: 55_000 },
  mango: { multiplier: 25, weight: 33_000 },
  strawberry: { multiplier: 45, weight: 18_000 },
  lucky: { multiplier: 0, weight: 12_000 },
};
export const LF_FRUITS = Object.keys(LF_ITEMS).filter((k) => LF_ITEMS[k].multiplier > 0);
/** Lucky lights the four 5x fruits (top row), Super Lucky the bottom row; each lit fruit pays its full multiplier. */
export const LF_BONUS_FRUITS: Record<string, string[]> = {
  lucky: ['orange', 'lemon', 'grape', 'cherry'],
  super_lucky: ['apple', 'watermelon', 'mango', 'strawberry'],
};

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
  /** Share of every round's bets the house keeps (%); the rest (+ the pool) is all a round may pay. */
  houseEdgePct: number;
};

export const LF_DEFAULTS = {
  maxRoundBet: 10_000_000,
  chestRewards: [0, 0, 0, 0, 0],
  houseEdgePct: 15,
};

export function validHouseEdge(v: unknown): v is number {
  return Number.isInteger(v) && (v as number) >= 5 && (v as number) <= 50;
}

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
    houseEdgePct: validHouseEdge(e[LF_KEYS.houseEdgePct]) ? (e[LF_KEYS.houseEdgePct] as number) : LF_DEFAULTS.houseEdgePct,
  };
  // Chests are paid outside the pool, so they must stay below the house edge.
  if (returnError(s)) s.chestRewards = LF_DEFAULTS.chestRewards;
  return s;
}

/** Extra % a player gets back from the daily chests at the worst point (just reaching a target). */
export function chestReturnPct(chestRewards: number[]): number {
  let sum = 0;
  return Math.max(...LF_CHEST_TARGETS.map((t, i) => ((sum += chestRewards[i]) / t) * 100));
}

/** Why these settings pay back too much, or null. Rounds never pay over (100 - edge)%; chests come on top. */
export function returnError(s: Pick<LuckyFruitSettings, 'chestRewards' | 'houseEdgePct'>): string | null {
  const chest = chestReturnPct(s.chestRewards);
  if (chest <= s.houseEdgePct / 2) return null;
  return `Chests would give back ${chest.toFixed(1)}%; keep them at ${(s.houseEdgePct / 2).toFixed(1)}% or less (half the ${s.houseEdgePct}% house edge)`;
}

export function settingsForApi(s: LuckyFruitSettings) {
  return {
    [LF_KEYS.enabled]: s.enabled,
    [LF_KEYS.weights]: s.weights,
    [LF_KEYS.maxRoundBet]: s.maxRoundBet,
    [LF_KEYS.chestRewards]: s.chestRewards,
    [LF_KEYS.houseEdgePct]: s.houseEdgePct,
  };
}

/** Base odds alone (%), as if every tile could always land: what the pool trims down to (100 - edge)%. */
export function rtpByFruit(s: Pick<LuckyFruitSettings, 'weights'>): Record<string, number> {
  const total = Object.values(s.weights).reduce((a, b) => a + b, 0);
  return Object.fromEntries(
    LF_FRUITS.map((f) => {
      const lit = Object.keys(LF_BONUS_FRUITS).filter((b) => LF_BONUS_FRUITS[b].includes(f));
      const p = (s.weights[f] + lit.reduce((a, b) => a + s.weights[b], 0)) / total;
      return [f, Math.round(p * LF_ITEMS[f].multiplier * 10_000) / 100];
    }),
  );
}

export function drawWinner(weights: Record<string, number>, rand: (max: number) => number = randomInt): string {
  const entries = Object.entries(weights).filter(([, w]) => w > 0);
  let roll = rand(entries.reduce((a, [, w]) => a + w, 0));
  for (const [k, w] of entries) {
    roll -= w;
    if (roll < 0) return k;
  }
  return entries[0][0];
}

/** Same tile this many rounds in a row: its weight is halved for the next draw. */
export const LF_STREAK = 3;

export type RoundInput = {
  weights: Record<string, number>;
  bets: Array<{ item: string; amount: bigint }>;
  /** Carried-over budget from earlier rounds (may be negative after a forced fallback). */
  pool: bigint;
  houseEdgePct: number;
  /** Latest first. */
  recentWinners: string[];
  rand?: (max: number) => number;
};

/**
 * Pool engine: a round may pay at most its bets x (100 - edge)% plus the pool. Tiles that would pay more are
 * left out, the rest are drawn by weight (CSPRNG). If none fits, the cheapest tile wins. Whatever is not paid
 * goes back to the pool, so over time players get back at most (100 - edge)% and big wins land once the pool can carry them.
 */
export function resolveRound(r: RoundInput): { winner: string; payout: bigint; poolAfter: bigint } {
  const totalBet = r.bets.reduce((a, b) => a + b.amount, 0n);
  const maxAllowed = (totalBet * BigInt(100 - r.houseEdgePct)) / 100n + r.pool;
  const payoutOf = (tile: string) => r.bets.reduce((a, b) => a + betPayout(b.item, b.amount, tile), 0n);
  const tiles = Object.keys(LF_ITEMS).map((k) => ({ k, payout: payoutOf(k) }));
  const streak = r.recentWinners.length >= LF_STREAK && r.recentWinners.slice(0, LF_STREAK).every((w) => w === r.recentWinners[0]) ? r.recentWinners[0] : null;
  const safe = tiles.filter((t) => t.payout <= maxAllowed && r.weights[t.k] > 0);
  let pick: { k: string; payout: bigint };
  if (safe.length === 0) {
    pick = tiles.reduce((a, b) => (b.payout < a.payout ? b : a));
  } else {
    const w = Object.fromEntries(safe.map((t) => [t.k, t.k === streak && safe.length > 1 ? Math.max(1, Math.floor(r.weights[t.k] / 2)) : r.weights[t.k]]));
    const k = drawWinner(w, r.rand);
    pick = safe.find((t) => t.k === k)!;
  }
  return { winner: pick.k, payout: pick.payout, poolAfter: maxAllowed - pick.payout };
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
