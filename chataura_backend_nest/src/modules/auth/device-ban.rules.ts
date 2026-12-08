/** Pure helpers for phone and email bans. Unit-tested. */

/** Stored on users.current_session_id when the phone is banned: every token of that account stops at once. */
export const DEVICE_BANNED_SESSION = 'device_banned';

/**
 * One form per mailbox, so a banned person cannot sign up again with a.b.c@gmail.com or abc+2@gmail.com
 * (Gmail ignores dots and anything after "+").
 */
export function canonicalEmail(raw: string): string {
  const email = String(raw ?? '').trim().toLowerCase();
  const at = email.lastIndexOf('@');
  if (at <= 0) return email;
  let local = email.slice(0, at).split('+')[0];
  let domain = email.slice(at + 1);
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    local = local.replace(/\./g, '');
    domain = 'gmail.com';
  }
  return `${local}@${domain}`;
}

/** The phone's ids from the request (Android ID + MediaDrm id), without blanks or repeats. */
export function phoneIds(deviceId: string | null, drmId: string | null): string[] {
  return [...new Set([deviceId, drmId].filter((v): v is string => !!v))];
}
