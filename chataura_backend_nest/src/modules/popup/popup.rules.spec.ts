import {
  audienceMatches,
  istDayStart,
  mayShowAny,
  offerPaused,
  parseOfferItems,
  percentOff,
  popupSettings,
  Viewer,
} from './popup.rules';

const base: Viewer = { balance: 0n, paidCount: 0, lastPaidAt: null, shownToday: 0, lastShownAt: null };
const now = new Date('2026-12-12T10:00:00Z');

describe('popup rules', () => {
  it('defaults: off, 60 min, 4 a day, 5M low balance, 24 h pause', () => {
    expect(popupSettings(undefined)).toEqual({
      enabled: false,
      cooldownMinutes: 60,
      maxPerDay: 4,
      lowBalanceCoins: 5_000_000,
      pauseAfterPurchaseHours: 24,
    });
    expect(popupSettings({ app_popups_enabled: 'true', popup_max_per_day: '6' })).toMatchObject({ enabled: true, maxPerDay: 6 });
  });

  it('frequency: off, daily cap, cooldown', () => {
    const on = popupSettings({ app_popups_enabled: true });
    expect(mayShowAny(popupSettings({}), base, now)).toBe(false);
    expect(mayShowAny(on, base, now)).toBe(true);
    expect(mayShowAny(on, { ...base, shownToday: 4 }, now)).toBe(false);
    expect(mayShowAny(on, { ...base, shownToday: 1, lastShownAt: new Date(now.getTime() - 59 * 60_000) }, now)).toBe(false);
    expect(mayShowAny(on, { ...base, shownToday: 1, lastShownAt: new Date(now.getTime() - 61 * 60_000) }, now)).toBe(true);
  });

  it('audience', () => {
    const s = popupSettings({});
    expect(audienceMatches('low_balance', s, { ...base, balance: 4_999_999n })).toBe(true);
    expect(audienceMatches('low_balance', s, { ...base, balance: 5_000_000n })).toBe(false);
    expect(audienceMatches('never_recharged', s, base)).toBe(true);
    expect(audienceMatches('recharged', s, base)).toBe(false);
    expect(audienceMatches('junk', s, base)).toBe(false);
  });

  it('offer pause after a recharge', () => {
    const s = popupSettings({});
    expect(offerPaused(s, { ...base, lastPaidAt: new Date(now.getTime() - 23 * 3_600_000) }, now)).toBe(true);
    expect(offerPaused(s, { ...base, lastPaidAt: new Date(now.getTime() - 25 * 3_600_000) }, now)).toBe(false);
  });

  it('IST day start', () => {
    expect(istDayStart(new Date('2026-12-12T10:00:00Z')).toISOString()).toBe('2026-12-11T18:30:00.000Z');
    expect(istDayStart(new Date('2026-12-12T18:29:00Z')).toISOString()).toBe('2026-12-11T18:30:00.000Z');
    expect(istDayStart(new Date('2026-12-12T18:31:00Z')).toISOString()).toBe('2026-12-12T18:30:00.000Z');
  });

  it('offer items + percent off', () => {
    expect(
      parseOfferItems([{ type: 'frame', id: 3, days: 7 }, { type: 'exp', id: 1, days: 7 }, { type: 'entry_bar', id: 0, days: 7 }]),
    ).toEqual([{ type: 'frame', id: 3, days: 7 }]);
    expect(percentOff(100, 1000)).toBe(90);
    expect(percentOff(100, null)).toBe(0);
    expect(percentOff(100, 90)).toBe(0);
  });
});
