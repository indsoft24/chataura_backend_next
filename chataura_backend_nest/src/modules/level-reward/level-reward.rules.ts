/**
 * XP level rewards: passing a listed level gives coins, a timed frame and / or a timed entry bar, once.
 * Settings live in `admin_settings.extra_settings`; a missing key = the default (off).
 */
export const LEVEL_REWARD_KEYS = {
  enabled: 'level_reward_enabled',
  rows: 'level_rewards',
  /** How many of the newest passed-over reward levels a user gets when many are due at once. */
  backfill: 'level_reward_backfill',
} as const;

export const MAX_REWARD_LEVEL = 500;
export const MAX_REWARD_DAYS = 365;

export interface LevelRewardRow {
  level: number;
  coins: number;
  frameId: bigint | null;
  frameDays: number;
  entryBarId: bigint | null;
  entryBarDays: number;
}

export interface LevelRewardSettings {
  enabled: boolean;
  rows: LevelRewardRow[];
  backfill: number;
}

const toId = (v: unknown): bigint | null => {
  const s = typeof v === 'number' || typeof v === 'string' ? String(v).trim() : '';
  return /^\d{1,18}$/.test(s) && s !== '0' ? BigInt(s) : null;
};

const int = (v: unknown, min: number, max: number, dflt: number) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : dflt;
};

/** Stored shape: [{ level, coins, frame_id, frame_days, entry_bar_id, entry_bar_days }]. Empty / bad rows are dropped. */
export function parseRewardRows(raw: unknown): LevelRewardRow[] {
  if (!Array.isArray(raw)) return [];
  const out = new Map<number, LevelRewardRow>();
  for (const r of raw as Array<Record<string, unknown>>) {
    const level = Number(r?.level);
    if (!Number.isInteger(level) || level < 2 || level > MAX_REWARD_LEVEL) continue;
    const row: LevelRewardRow = {
      level,
      coins: int(r.coins, 0, 1_000_000_000_000, 0),
      frameId: toId(r.frame_id),
      frameDays: int(r.frame_days, 1, MAX_REWARD_DAYS, 7),
      entryBarId: toId(r.entry_bar_id),
      entryBarDays: int(r.entry_bar_days, 1, MAX_REWARD_DAYS, 7),
    };
    if (row.coins > 0 || row.frameId || row.entryBarId) out.set(level, row);
  }
  return [...out.values()].sort((a, b) => a.level - b.level);
}

export function levelRewardSettings(extra: unknown): LevelRewardSettings {
  const x = (extra as Record<string, unknown> | null) ?? {};
  const k = LEVEL_REWARD_KEYS;
  return {
    enabled: x[k.enabled] === true || x[k.enabled] === 'true',
    rows: parseRewardRows(x[k.rows]),
    backfill: int(x[k.backfill], 1, 50, 3),
  };
}

/**
 * Of the reward levels a user has passed but not been given, the newest `backfill` are given and the
 * rest are skipped (a user who passed ten levels before this existed gets the last few, not all ten).
 */
export function splitDue(due: LevelRewardRow[], backfill: number): { give: LevelRewardRow[]; skip: LevelRewardRow[] } {
  const newestFirst = [...due].sort((a, b) => b.level - a.level);
  return { give: newestFirst.slice(0, backfill).reverse(), skip: newestFirst.slice(backfill) };
}
