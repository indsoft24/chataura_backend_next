import { cleanAssets, pickLiveTheme, ThemeRow } from './app-theme.rules';

const now = new Date('2026-12-24T10:00:00Z');
const row = (o: Partial<ThemeRow>): ThemeRow => ({
  key: 'christmas', isActive: true, startsAt: null, endsAt: null, priority: 0,
  assets: { home_bg: 'https://cdn.chataura.in/a.webp' }, updatedAt: new Date('2026-12-20T00:00:00Z'), ...o,
});

describe('app theme rules', () => {
  it('nothing when the master switch is off', () => {
    expect(pickLiveTheme([row({})], now, false)).toBeNull();
  });

  it('respects on/off and the date window', () => {
    expect(pickLiveTheme([row({ isActive: false })], now, true)).toBeNull();
    expect(pickLiveTheme([row({ startsAt: new Date('2026-12-25T00:00:00Z') })], now, true)).toBeNull();
    expect(pickLiveTheme([row({ endsAt: now })], now, true)).toBeNull();
    expect(pickLiveTheme([row({ startsAt: new Date('2026-12-20T00:00:00Z'), endsAt: new Date('2026-12-27T00:00:00Z') })], now, true)?.key).toBe('christmas');
  });

  it('higher priority wins over a decorative theme', () => {
    const t = pickLiveTheme([row({ key: 'deco', priority: 0 }), row({ key: 'xmas', priority: 10 })], now, true);
    expect(t?.key).toBe('xmas');
    expect(t?.version).toBe(new Date('2026-12-20T00:00:00Z').getTime());
  });

  it('drops unknown slots and non-https links; a theme with no pictures is not shown', () => {
    expect(cleanAssets({ home_bg: 'http://x/a.webp', seat_mic: 'https://cdn.chataura.in/m.webp', evil: 'https://x' }))
      .toEqual({ seat_mic: 'https://cdn.chataura.in/m.webp' });
    expect(pickLiveTheme([row({ assets: {} })], now, true)).toBeNull();
  });
});
