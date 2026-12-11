/**
 * Host hourly pay: the room's host earns a fixed amount for every full hour they stay in the room as host
 * (counted from room heartbeats, per IST day, up to a daily cap). Settings live in admin_settings.extra_settings
 * (admin panel → Staff & Host Commissions); off when the switch is missing.
 */
export const HOST_PAY_KEYS = {
  enabled: 'host_hourly_enabled',
  reward: 'host_hourly_reward',
  amount: 'host_hourly_amount',
  maxHours: 'host_hourly_max_hours',
} as const;

export const HOST_PAY_AMOUNT_MAX = 10_000_000;
export const HOST_PAY_MAX_HOURS_DEFAULT = 8;

export type HostPaySettings = {
  enabled: boolean;
  reward: 'coins' | 'gems';
  amount: number;
  maxHours: number;
};

function int(raw: unknown, min: number, max: number, fallback: number): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export function readHostPaySettings(extra: Record<string, unknown> | null | undefined): HostPaySettings {
  const e = extra ?? {};
  const amount = int(e[HOST_PAY_KEYS.amount], 0, HOST_PAY_AMOUNT_MAX, 0);
  return {
    enabled: (e[HOST_PAY_KEYS.enabled] === true || e[HOST_PAY_KEYS.enabled] === 'true') && amount > 0,
    reward: e[HOST_PAY_KEYS.reward] === 'gems' ? 'gems' : 'coins',
    amount,
    maxHours: int(e[HOST_PAY_KEYS.maxHours], 1, 24, HOST_PAY_MAX_HOURS_DEFAULT),
  };
}

export function hostPaySettingsForApi(extra: Record<string, unknown> | null | undefined) {
  const s = readHostPaySettings(extra);
  return {
    // The switch as stored, so the panel can show "on" even before an amount is typed.
    [HOST_PAY_KEYS.enabled]: extra?.[HOST_PAY_KEYS.enabled] === true,
    [HOST_PAY_KEYS.reward]: s.reward,
    [HOST_PAY_KEYS.amount]: s.amount,
    [HOST_PAY_KEYS.maxHours]: s.maxHours,
  };
}

/** IST calendar day (YYYY-MM-DD); the daily cap resets at IST midnight. */
export function istDay(now = new Date()): string {
  return new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}

/** Full hours earned today after this heartbeat, capped. */
export function hostHoursEarned(totalSeconds: number, maxHours: number): number {
  return Math.min(Math.floor(Math.max(0, totalSeconds) / 3600), maxHours);
}
