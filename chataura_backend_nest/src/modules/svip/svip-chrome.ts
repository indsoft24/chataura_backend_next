/**
 * SVIP fields other users see (seats, room members, profiles). Pure and synchronous so every
 * serializer can add them from an included `user.svip` row without extra queries.
 *
 * Uses the stored status, which the hourly renewal job moves to 'expired' after grace; perks
 * may therefore outlive the grace window by up to one job run.
 */

export type SvipChromeRow =
  | {
      level: number;
      status: string;
      bubbleOn: boolean;
      roomCardOn: boolean;
      micWaveOn: boolean;
      bubbleLevel?: number | null;
      roomCardLevel?: number | null;
      micWaveLevel?: number | null;
      profileBgUrl?: string | null;
      profileBgUrls?: string[];
      vipId?: string | null;
      motionAvatarUrl?: string | null;
      periodEndsAt?: Date;
    }
  | null
  | undefined;

export function svipLevelOf(m: SvipChromeRow): number {
  return m && m.status !== 'expired' && m.level > 0 ? m.level : 0;
}

/** Past the paid period (grace): the title, entrance, chat bubble and frame stay; every other perk is off. */
export function svipInGrace(m: SvipChromeRow): boolean {
  return !!m && svipLevelOf(m) > 0 && !!m.periodEndsAt && Date.now() >= m.periodEndsAt.getTime();
}

/** The level for the extra perks (pictures, visitors, SVIP gifts / emoji, background...). 0 in grace. */
export function svipFullLevelOf(m: SvipChromeRow): number {
  return svipInGrace(m) ? 0 : svipLevelOf(m);
}

/** Custom profile background, only while SVIP is fully active (not in grace). */
export function svipProfileBg(m: SvipChromeRow): string | null {
  return svipFullLevelOf(m) > 0 ? (m!.profileBgUrl ?? null) : null;
}

/** Background slides, only while SVIP is fully active (not in grace). Older rows fall back to the single url. */
export function svipProfileBgs(m: SvipChromeRow): string[] {
  if (svipFullLevelOf(m) <= 0) return [];
  const list = m!.profileBgUrls ?? [];
  return list.length ? list : m!.profileBgUrl ? [m!.profileBgUrl] : [];
}

/** Which level's design a member shows for one item: their pick (any level up to their own), else their own level. */
export function svipStyleLevel(level: number, pick: number | null | undefined): number {
  return pick != null && pick >= 1 && pick <= level ? pick : level;
}

export function svipClientFields(m: SvipChromeRow) {
  const level = svipLevelOf(m);
  const full = svipFullLevelOf(m) > 0;
  return {
    svip_level: level,
    svip: level
      ? {
          level,
          bubble: m!.bubbleOn,
          room_card: full && m!.roomCardOn,
          mic_wave: full && m!.micWaveOn,
          // The level whose design each item shows (SVIP 3 may show SVIP 1 / 2 looks). Old apps ignore these and use `level`.
          bubble_level: svipStyleLevel(level, m!.bubbleLevel),
          room_card_level: svipStyleLevel(level, m!.roomCardLevel),
          mic_wave_level: svipStyleLevel(level, m!.micWaveLevel),
          // The level's animated profile background (video lives on GCS, URL in the app); off in grace like the other extra perks.
          profile_video: full,
          // SVIP 3: the member's own ID (the app draws it colourful) and animated profile picture (profile page + room seat).
          vip_id: level >= 3 ? (m!.vipId ?? null) : null,
          motion_avatar: level >= 3 ? (m!.motionAvatarUrl ?? null) : null,
        }
      : null,
  };
}
