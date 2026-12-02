/** Pure rules for the SVIP 3 extras (own ID, animated picture, custom room themes). Unit-tested; the service only does the database work. */

/** Lowest SVIP level that unlocks the three extras. */
export const SVIP_EXTRAS_LEVEL = 3;

/** Own ID: numbers only, 1 to 12 digits, any digits the member likes (first come, first served). Show-only: the real ID is never touched. */
export const VIP_ID_RE = /^\d{1,12}$/;

export function checkVipIdFormat(raw: unknown): { ok: true; id: string } | { ok: false; code: string; message: string } {
  const id = String(raw ?? '').trim();
  if (!/^\d+$/.test(id)) return { ok: false, code: 'ID_DIGITS_ONLY', message: 'Use numbers only' };
  if (id.length > 12) return { ok: false, code: 'ID_LENGTH', message: 'Your ID can be up to 12 numbers' };
  return { ok: true, id };
}

/** Custom room themes: 2 per member, ever (the database enforces it with a unique slot). */
export const MAX_CUSTOM_THEMES = 2;
export const CUSTOM_THEME_SLOTS = [1, 2] as const;

/** First free slot given the slots held by pending / approved / removed themes (rejected ones are not passed in). */
export function nextThemeSlot(taken: Array<number | null | undefined>): 1 | 2 | null {
  for (const s of CUSTOM_THEME_SLOTS) if (!taken.includes(s)) return s;
  return null;
}

/** Animated profile picture limits. */
export const MOTION_MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
export const MOTION_MAX_MS = 3000;
export const MOTION_SIZE_PX = 256;
export const MOTION_MAX_OUT_BYTES = 400 * 1024;

/** Custom theme picture limits. */
export const THEME_MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
export const THEME_MAX_OUT_BYTES = 700 * 1024;
export const THEME_MAX_MS = 3000;
export const THEME_NAME_MAX = 40;

export function cleanThemeName(raw: unknown): string {
  return String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, THEME_NAME_MAX);
}

/** How many leading frames fit into `maxMs` (always at least 1). `delays` in ms; a 0 delay counts as 100 ms like browsers do. */
export function framesWithin(delays: number[] | undefined, pages: number, maxMs: number): number {
  if (!delays || delays.length === 0 || pages <= 1) return Math.max(1, pages);
  let total = 0;
  let n = 0;
  for (let i = 0; i < pages; i++) {
    total += delays[i] > 0 ? delays[i] : 100;
    if (total > maxMs && n > 0) break;
    n++;
  }
  return Math.max(1, n);
}

/** Why a member's custom ID / picture / themes stop showing: no active SVIP 3 (expired, below level 3, or no row). */
export function extrasActive(row: { level: number; status: string } | null | undefined): boolean {
  return !!row && row.status !== 'expired' && row.level >= SVIP_EXTRAS_LEVEL;
}
