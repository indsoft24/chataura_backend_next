/**
 * Room picture links: only a picture this server stored through POST /upload (bytes checked, rebuilt with sharp,
 * virus-scanned) is accepted. Any other link (outside sites, javascript:, svg, paths with ../) is refused, so a room
 * picture can never point at something we did not process.
 *
 * Returns undefined when nothing usable was sent, null to clear the picture, or the cleaned link.
 */
export function roomCoverFromInput(
  raw: unknown,
  publicBase = process.env.PUBLIC_BASE_URL || 'http://localhost:3000',
): string | null | undefined | false {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') return false;
  const url = raw.trim();
  if (!url) return null;
  const prefix = `${publicBase.replace(/\/+$/, '')}/uploads/`;
  if (!url.startsWith(prefix)) return false;
  const name = url.slice(prefix.length);
  return /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,200}\.(webp|jpe?g|png|gif)$/i.test(name) ? url : false;
}
