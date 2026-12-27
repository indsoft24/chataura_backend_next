import { appLiveDocRoom, bannerAllowed, crossedNearLaunch, roomBannerSettings } from './room-banner.rules';

describe('room banner rules', () => {
  it('is off until switched on, then uses the coin minimums', () => {
    expect(bannerAllowed(roomBannerSettings(null), 'rocket', 0)).toBe(false);
    const s = roomBannerSettings({ room_banner_enabled: true, room_banner_gift_min_coins: '500' });
    expect(bannerAllowed(s, 'rocket', 0)).toBe(true);
    expect(bannerAllowed(s, 'lucky_bag', 9_999)).toBe(false);
    expect(bannerAllowed(s, 'lucky_bag', 10_000)).toBe(true);
    expect(bannerAllowed(s, 'big_gift', 499)).toBe(false);
    expect(bannerAllowed(s, 'big_gift', 500)).toBe(true);
    expect(bannerAllowed(s, 'game_win', 4_999_999)).toBe(false);
    expect(bannerAllowed(s, 'game_win', 5_000_000)).toBe(true);
  });

  it('fires once when the rocket passes the near-launch line', () => {
    expect(crossedNearLaunch(60, 69, 100, 0.7)).toBe(false);
    expect(crossedNearLaunch(60, 70, 100, 0.7)).toBe(true);
    expect(crossedNearLaunch(70, 80, 100, 0.7)).toBe(false);
    expect(crossedNearLaunch(60, 100, 100, 0.7)).toBe(false); // launched, not "about to"
  });

  it('keeps staging apart from production', () => {
    expect(appLiveDocRoom('https://chataura.in')).toBe('_app');
    expect(appLiveDocRoom('https://chataura.in/test')).toBe('_app_test');
    expect(appLiveDocRoom(undefined)).toBe('_app');
  });
});
