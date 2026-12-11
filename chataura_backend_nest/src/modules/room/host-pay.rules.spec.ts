import { hostHoursEarned, istDay, readHostPaySettings } from './host-pay.rules';

describe('host pay rules', () => {
  it('is off unless switched on with an amount', () => {
    expect(readHostPaySettings(undefined).enabled).toBe(false);
    expect(readHostPaySettings({ host_hourly_enabled: true }).enabled).toBe(false);
    expect(readHostPaySettings({ host_hourly_enabled: true, host_hourly_amount: 500 }).enabled).toBe(true);
  });

  it('clamps values and defaults to coins / 8 hours', () => {
    const s = readHostPaySettings({ host_hourly_amount: '-5', host_hourly_max_hours: 99, host_hourly_reward: 'x' });
    expect(s).toMatchObject({ amount: 0, maxHours: 24, reward: 'coins' });
    expect(readHostPaySettings({}).maxHours).toBe(8);
    expect(readHostPaySettings({ host_hourly_reward: 'gems' }).reward).toBe('gems');
  });

  it('counts full hours up to the cap', () => {
    expect(hostHoursEarned(3599, 8)).toBe(0);
    expect(hostHoursEarned(3600, 8)).toBe(1);
    expect(hostHoursEarned(10 * 3600, 8)).toBe(8);
  });

  it('uses the IST day', () => {
    expect(istDay(new Date('2026-12-11T18:29:00Z'))).toBe('2026-12-11');
    expect(istDay(new Date('2026-12-11T18:31:00Z'))).toBe('2026-12-12');
  });
});
