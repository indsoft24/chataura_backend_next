/** Every picture a theme can change. The app knows the same names; a missing slot keeps the normal look there. */
export const THEME_SLOTS = [
  // Home
  'home_bg', 'home_search', 'home_bell', 'home_ranking', 'home_cp', 'home_myroom',
  'nav_home', 'nav_reels', 'nav_message', 'nav_me',
  // Me tab
  'profile_bg', 'tile_svip', 'tile_earn', 'tile_store', 'tile_cashcard', 'tile_refer',
  'menu_edit', 'menu_visitors', 'menu_requests', 'menu_relations', 'menu_rank', 'menu_moments',
  'menu_safety', 'menu_faq', 'menu_settings',
  // Profile sheet (tap a user)
  'sheet_bg', 'sheet_profile', 'sheet_message', 'sheet_gift',
  // Empty room seat
  'seat_mic', 'seat_ring',
] as const;

export type ThemeSlot = (typeof THEME_SLOTS)[number];

export interface ThemeRow {
  key: string;
  isActive: boolean;
  startsAt: Date | null;
  endsAt: Date | null;
  priority: number;
  assets: unknown;
  updatedAt: Date;
}

/** Keeps only known slots with an https link (the admin panel uploads to the CDN). */
export function cleanAssets(raw: unknown): Partial<Record<ThemeSlot, string>> {
  const out: Partial<Record<ThemeSlot, string>> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const slot of THEME_SLOTS) {
    const v = (raw as Record<string, unknown>)[slot];
    if (typeof v === 'string' && /^https:\/\/\S+$/.test(v) && v.length <= 1024) out[slot] = v;
  }
  return out;
}

/** The theme the app shows now: master switch on, theme on, inside its dates; highest priority, then newest. */
export function pickLiveTheme(rows: ThemeRow[], now: Date, enabled: boolean) {
  if (!enabled) return null;
  const live = rows
    .filter((r) => r.isActive && (!r.startsAt || r.startsAt <= now) && (!r.endsAt || r.endsAt > now))
    .sort((a, b) => b.priority - a.priority || b.updatedAt.getTime() - a.updatedAt.getTime())[0];
  if (!live) return null;
  const assets = cleanAssets(live.assets);
  if (!Object.keys(assets).length) return null;
  // version changes on every edit, so phones refresh their saved copy
  return { key: live.key, version: live.updatedAt.getTime(), assets };
}
