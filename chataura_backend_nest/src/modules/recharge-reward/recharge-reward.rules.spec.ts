import { extendFrom, rechargeRewardSettings, rewardFor, shortenBy } from './recharge-reward.rules';

describe('recharge reward rules', () => {
  const s = rechargeRewardSettings({
    recharge_reward_enabled: true,
    recharge_reward_first_frame_id: 12,
    recharge_reward_big_entry_bar_id: '7',
  });

  it('uses the defaults the owner asked for', () => {
    expect(s.firstMinInr).toBe(100);
    expect(s.bigMinInr).toBe(500);
    expect(s.firstDays).toBe(7);
    expect(s.bigDays).toBe(7);
    expect(s.sellerCoinsPerInr).toBe(50_000);
    expect(s.firstFrameId).toBe(12n);
    expect(s.bigEntryBarId).toBe(7n);
    expect(rechargeRewardSettings({}).enabled).toBe(false);
  });

  it('first recharge of Rs 100 gives the frame only', () => {
    expect(rewardFor(s, { amountInr: 100, svipUsed: false, firstEligible: true })).toEqual({ frame: true, entryBar: false });
    expect(rewardFor(s, { amountInr: 99, svipUsed: false, firstEligible: true })).toEqual({ frame: false, entryBar: false });
  });

  it('first recharge of Rs 500 gives both; later ones only the entry bar', () => {
    expect(rewardFor(s, { amountInr: 500, svipUsed: false, firstEligible: true })).toEqual({ frame: true, entryBar: true });
    expect(rewardFor(s, { amountInr: 800, svipUsed: false, firstEligible: false })).toEqual({ frame: false, entryBar: true });
  });

  it('a recharge SVIP used gives nothing', () => {
    expect(rewardFor(s, { amountInr: 5000, svipUsed: true, firstEligible: true })).toEqual({ frame: false, entryBar: false });
  });

  it('nothing set in the panel = nothing given', () => {
    const empty = rechargeRewardSettings({ recharge_reward_enabled: true });
    expect(rewardFor(empty, { amountInr: 5000, svipUsed: false, firstEligible: true })).toEqual({ frame: false, entryBar: false });
  });

  it('adds days to what is left and a refund takes exactly them back', () => {
    const now = new Date('2026-12-11T00:00:00Z');
    expect(extendFrom(null, now, 7).toISOString()).toBe('2026-12-18T00:00:00.000Z');
    expect(extendFrom(new Date('2026-12-01T00:00:00Z'), now, 7).toISOString()).toBe('2026-12-18T00:00:00.000Z');
    const later = extendFrom(new Date('2026-12-15T00:00:00Z'), now, 7);
    expect(later.toISOString()).toBe('2026-12-22T00:00:00.000Z');
    expect(shortenBy(later, 7).toISOString()).toBe('2026-12-15T00:00:00.000Z');
  });
});
