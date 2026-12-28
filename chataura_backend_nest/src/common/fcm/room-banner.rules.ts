/** App-wide "something is happening in a room" banner. Pure rules, no DB. Ships off. */
export const ROOM_BANNER_KEYS = {
  enabled: 'room_banner_enabled',
  bagMinCoins: 'room_banner_bag_min_coins',
  giftMinCoins: 'room_banner_gift_min_coins',
  royalMinCoins: 'room_banner_royal_min_coins',
  winMinCoins: 'room_banner_win_min_coins',
} as const;

/** One room may not send the same kind of banner again for this long. */
export const ROOM_BANNER_COOLDOWN_MS = 2 * 60_000;
/** Bags carry their own end time; other banners are stale after this. */
export const ROOM_BANNER_TTL_MS = 60_000;

export type RoomBannerKind = 'lucky_bag' | 'lucky_bag_soon' | 'rocket' | 'big_gift' | 'royal_gift' | 'game_win';

export function roomBannerSettings(extra: unknown) {
  const e = (extra && typeof extra === 'object' ? extra : {}) as Record<string, unknown>;
  const coins = (key: string, def: number) => {
    const n = Number(e[key] ?? def);
    return Number.isFinite(n) && n >= 0 ? n : def;
  };
  return {
    enabled: e[ROOM_BANNER_KEYS.enabled] === true,
    bagMinCoins: coins(ROOM_BANNER_KEYS.bagMinCoins, 10_000),
    giftMinCoins: coins(ROOM_BANNER_KEYS.giftMinCoins, 1_000_000),
    royalMinCoins: coins(ROOM_BANNER_KEYS.royalMinCoins, 5_000_000),
    winMinCoins: coins(ROOM_BANNER_KEYS.winMinCoins, 5_000_000),
  };
}

export function bannerAllowed(s: ReturnType<typeof roomBannerSettings>, kind: RoomBannerKind, coins: number): boolean {
  if (!s.enabled) return false;
  if (kind === 'lucky_bag' || kind === 'lucky_bag_soon') return coins >= s.bagMinCoins;
  if (kind === 'big_gift' || kind === 'royal_gift') return coins >= s.giftMinCoins;
  if (kind === 'game_win') return coins >= s.winMinCoins;
  return true;
}

/** True only for the contribution that takes the rocket over the "about to launch" line. */
export function crossedNearLaunch(before: number, after: number, threshold: number, ratio: number): boolean {
  const line = threshold * ratio;
  return threshold > 0 && before < line && after >= line && after < threshold;
}

/** Staging shares the Firebase project, so it writes its own document (the app picks by API URL). */
export function appLiveDocRoom(publicBaseUrl: string | undefined): string {
  return /\/test\/?$/.test(publicBaseUrl ?? '') ? '_app_test' : '_app';
}
