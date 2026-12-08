import type { AdminSetting } from '@prisma/client';
import { TtlMemo } from './ttl-memo';

/** How long a read-only display path may reuse the admin_settings row. Every save clears it at once. */
export const ADMIN_SETTINGS_TTL_MS = 10_000;

const memo = new TtlMemo(1);

type Reader = { adminSetting: { findUnique(args: { where: { id: number } }): Promise<AdminSetting | null> } };

/**
 * The admin_settings row (id 1) for hot read-only paths (bonus config, game on/off flags, room video flag).
 * Not for money: payouts, prices and read-modify-write saves keep reading the table directly.
 */
export function cachedAdminSettings(prisma: Reader): Promise<AdminSetting | null> {
  return memo.get('row', ADMIN_SETTINGS_TTL_MS, () => prisma.adminSetting.findUnique({ where: { id: 1 } }));
}

/** Call after every write to admin_settings. */
export function clearAdminSettingsCache() {
  memo.clear();
}
