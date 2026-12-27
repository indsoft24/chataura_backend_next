import { Prisma, PrismaClient } from '@prisma/client';

/**
 * Recharge levels: money recharged since the feature went live (Razorpay + coin seller) adds up;
 * passing a level's rupee amount gives that level's permanent rewards (a frame and / or an entry bar).
 * Settings live in `admin_settings.extra_settings`; a missing key = the default.
 */

export const RECHARGE_LEVEL_KEYS = {
  enabled: 'recharge_level_enabled',
  /** Set by the server the first time the switch goes on; recharges before it never count. */
  startAt: 'recharge_level_start_at',
  levels: 'recharge_levels',
  sellerCoinsPerInr: 'recharge_level_seller_coins_per_inr',
} as const;

export const MAX_RECHARGE_LEVEL = 10;

export interface RechargeLevelRow {
  level: number;
  minInr: number;
  frameId: bigint | null;
  entryBarId: bigint | null;
  /** Coins given once with the level; 0 = none. */
  coins: number;
}

export interface RechargeLevelSettings {
  enabled: boolean;
  startAt: Date | null;
  /** Only levels with an amount set, ascending. */
  levels: RechargeLevelRow[];
  /** Coin-seller transfer → rupees: this many coins = Rs 1. */
  sellerCoinsPerInr: number;
}

export const toId = (v: unknown): bigint | null => {
  const s = typeof v === 'number' || typeof v === 'string' ? String(v).trim() : '';
  return /^\d{1,18}$/.test(s) && s !== '0' ? BigInt(s) : null;
};

/** Stored shape: [{ level, min_inr, frame_id, entry_bar_id, coins }]. Bad rows are dropped. */
export function parseLevels(raw: unknown): RechargeLevelRow[] {
  if (!Array.isArray(raw)) return [];
  const out: RechargeLevelRow[] = [];
  for (const r of raw as Array<Record<string, unknown>>) {
    const level = Number(r?.level);
    const minInr = Number(r?.min_inr);
    if (!Number.isInteger(level) || level < 1 || level > MAX_RECHARGE_LEVEL) continue;
    if (!Number.isFinite(minInr) || minInr <= 0) continue;
    const coins = Number(r.coins);
    out.push({
      level,
      minInr,
      frameId: toId(r.frame_id),
      entryBarId: toId(r.entry_bar_id),
      coins: Number.isInteger(coins) && coins > 0 && coins <= 1_000_000_000_000 ? coins : 0,
    });
  }
  return out.sort((a, b) => a.level - b.level);
}

export function rechargeLevelSettings(extra: unknown): RechargeLevelSettings {
  const x = (extra as Record<string, unknown> | null) ?? {};
  const k = RECHARGE_LEVEL_KEYS;
  const start = typeof x[k.startAt] === 'string' ? new Date(x[k.startAt] as string) : null;
  const coins = Number(x[k.sellerCoinsPerInr]);
  return {
    enabled: x[k.enabled] === true || x[k.enabled] === 'true',
    startAt: start && !Number.isNaN(start.getTime()) ? start : null,
    levels: parseLevels(x[k.levels]),
    sellerCoinsPerInr: Number.isInteger(coins) && coins >= 1 ? coins : 50_000,
  };
}

/**
 * Admin input check: levels 1..N with no gaps, each amount higher than the one before. Returns the
 * error message, or null when fine.
 */
export function levelsError(levels: RechargeLevelRow[]): string | null {
  for (let i = 0; i < levels.length; i++) {
    if (levels[i].level !== i + 1) return `Set level ${i + 1} before level ${levels[i].level}`;
    if (i > 0 && levels[i].minInr <= levels[i - 1].minInr)
      return `Level ${levels[i].level} must need more than level ${levels[i - 1].level} (Rs ${levels[i - 1].minInr})`;
  }
  return null;
}

/** Every level the total has reached (the rows themselves). */
export function levelsReached(levels: RechargeLevelRow[], totalInr: number): RechargeLevelRow[] {
  return levels.filter((l) => totalInr >= l.minInr);
}

/** Recharge level shown on a profile: highest level reached, 0 while the feature is off. */
export async function rechargeLevelFor(db: Prisma.TransactionClient | PrismaClient, userId: bigint): Promise<number> {
  const [row, top] = await Promise.all([
    db.adminSetting.findUnique({ where: { id: 1 }, select: { extraSettings: true } }),
    db.rechargeLevelGrant.aggregate({ where: { userId }, _max: { level: true } }),
  ]);
  return rechargeLevelSettings(row?.extraSettings).enabled ? (top._max.level ?? 0) : 0;
}
