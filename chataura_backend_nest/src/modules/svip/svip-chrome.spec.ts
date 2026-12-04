import { svipClientFields } from './svip-chrome';

const row = (periodEndsAt: Date) => ({ level: 2, status: 'active', bubbleOn: true, roomCardOn: true, micWaveOn: true, periodEndsAt });

describe('svipClientFields profile_video', () => {
  it('is on for an active member and off in grace', () => {
    expect(svipClientFields(row(new Date(Date.now() + 864e5))).svip?.profile_video).toBe(true);
    expect(svipClientFields(row(new Date(Date.now() - 864e5))).svip?.profile_video).toBe(false);
  });
});

describe('svipStyleLevel', () => {
  it('uses the pick when it is a level up to the own one, else the own level', () => {
    const { svipStyleLevel } = require('./svip-chrome');
    expect(svipStyleLevel(3, 1)).toBe(1);
    expect(svipStyleLevel(3, null)).toBe(3);
    expect(svipStyleLevel(2, 3)).toBe(2);
    expect(svipStyleLevel(3, 0)).toBe(3);
  });
});
