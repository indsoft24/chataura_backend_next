import { eligibleFrames, relationshipFrameSlugs, staffRoleKey } from './frame-eligibility';

const f = (id: number, category: string | null, slug: string | null = null, animationKey: string | null = null) => ({
  id: BigInt(id),
  category,
  slug,
  animationKey,
});

const frames = [
  f(1, 'avatar', 'legendary'),
  f(2, 'avatar', 'cat_paw'),
  f(3, 'rocket', 'rocket_frame_lv1_emerald'),
  f(4, 'special', 'support_frame_official'),
  f(5, 'role', 'royal_laurel', 'admin'),
  f(6, 'role', 'ice_wings', 'coin_seller'),
  f(7, 'RELATIONSHIP', 'rel_frame_cp_normal'),
  f(8, 'RELATIONSHIP', 'rel_frame_cp_rank1'),
  f(9, 'RELATIONSHIP', 'rel_frame_bcp_normal'),
  f(10, 'private', 'private_super_bd'),
];
const now = new Date('2026-10-16T12:00:00Z');
const base = { frames, unlocks: [], role: 'user', staffBadgeType: null, isStarAccount: false, relationships: [], now };

describe('eligibleFrames', () => {
  it('SVIP frame: only from an SVIP grant, and only until it expires', () => {
    const svip = [...frames, f(10, 'svip', 'svip1_frame')];
    const until = new Date(now.getTime() + 86400000);
    const granted = eligibleFrames({ ...base, frames: svip, unlocks: [{ frameId: 10n, expiresAt: until, coinsPaid: 0, unlockType: 'svip' }] });
    expect(granted.get('10')).toBe('svip');
    const levelRow = eligibleFrames({ ...base, frames: svip, unlocks: [{ frameId: 10n, expiresAt: null, coinsPaid: 0, unlockType: 'level' }] });
    expect(levelRow.has('10')).toBe(false);
    const expired = eligibleFrames({ ...base, frames: svip, unlocks: [{ frameId: 10n, expiresAt: now, coinsPaid: 0, unlockType: 'svip' }] });
    expect(expired.has('10')).toBe(false);
  });

  it('normal user: owned paid / free / reward frames, skipping expired ones', () => {
    const out = eligibleFrames({
      ...base,
      isStarAccount: true,
      unlocks: [
        { frameId: 1n, expiresAt: null, coinsPaid: 100000, unlockType: 'purchase' },
        { frameId: 2n, expiresAt: null, coinsPaid: 0, unlockType: 'level' },
        { frameId: 3n, expiresAt: new Date('2026-10-15T00:00:00Z'), coinsPaid: 0, unlockType: 'rocket' },
        { frameId: 4n, expiresAt: null, coinsPaid: 0, unlockType: 'admin' },
      ],
    });
    expect(Object.fromEntries(out)).toEqual({ '1': 'paid', '2': 'free', '4': 'support' });
  });

  it('C.S frame: every star account, nobody else (staff and grants alone do not count)', () => {
    const admin = { frameId: 4n, expiresAt: null, coinsPaid: 0, unlockType: 'admin' };
    expect(eligibleFrames({ ...base, unlocks: [admin] }).has('4')).toBe(false);
    expect(eligibleFrames({ ...base, role: 'admin', staffBadgeType: 'admin' }).has('4')).toBe(false);
    expect(eligibleFrames({ ...base, isStarAccount: true }).get('4')).toBe('support');
    expect(eligibleFrames({ ...base, role: 'seller', isStarAccount: true }).get('4')).toBe('support');
    const rocketBought = { frameId: 3n, expiresAt: null, coinsPaid: 0, unlockType: 'purchase' };
    expect(eligibleFrames({ ...base, unlocks: [rocketBought] }).has('3')).toBe(false);
  });

  it('staff keep every owned frame and also get their role frames', () => {
    const out = eligibleFrames({
      ...base,
      role: 'admin',
      unlocks: [{ frameId: 1n, expiresAt: null, coinsPaid: 100000, unlockType: 'purchase' }],
    });
    expect(Object.fromEntries(out)).toEqual({ '1': 'paid', '5': 'role' });
  });

  it('merchant frames: a seller owns every coin_seller role frame; nobody else does', () => {
    const merchant = [...frames, f(293, 'role', 'merchant_frame_gold', 'coin_seller'), f(296, 'role', 'merchant_frame_sapphire', 'coin_seller')];
    const seller = eligibleFrames({ ...base, frames: merchant, role: 'seller' });
    expect(Object.fromEntries(seller)).toEqual({ '6': 'role', '293': 'role', '296': 'role' });
    const user = eligibleFrames({
      ...base,
      frames: merchant,
      unlocks: [{ frameId: 293n, expiresAt: null, coinsPaid: 0, unlockType: 'admin' }],
    });
    expect(user.size).toBe(0);
    expect(eligibleFrames({ ...base, frames: merchant, role: 'admin' }).has('293')).toBe(false);
  });

  it('role frames come only from the current role, never from an old unlock row', () => {
    const out = eligibleFrames({
      ...base,
      unlocks: [{ frameId: 5n, expiresAt: null, coinsPaid: 0, unlockType: 'role' }],
    });
    expect(out.size).toBe(0);
  });

  it('active CP gives the CP frame, rank 1 adds the rank-1 frame; BCP stays locked', () => {
    expect(Object.fromEntries(eligibleFrames({ ...base, relationships: [{ typeCode: 'cp', isRank1: false }] }))).toEqual({
      '7': 'cp',
    });
    expect(Object.fromEntries(eligibleFrames({ ...base, relationships: [{ typeCode: 'cp', isRank1: true }] }))).toEqual({
      '7': 'cp',
      '8': 'cp',
    });
  });
});

describe('helpers', () => {
  it('maps staff roles to role-frame keys', () => {
    expect(staffRoleKey('user', null)).toBeNull();
    expect(staffRoleKey('seller', null)).toBe('coin_seller');
    expect(staffRoleKey('admin', 'CEO')).toBe('ceo');
  });

  it('only CP / BCP relationships unlock frames', () => {
    expect(relationshipFrameSlugs('friend', false)).toEqual([]);
  });

  it('private frame: only from an admin grant, and not after it ends', () => {
    const grant = { frameId: 10n, coinsPaid: 0, unlockType: 'private' };
    expect(eligibleFrames({ ...base, unlocks: [{ ...grant, expiresAt: null }] }).has('10')).toBe(true);
    expect(eligibleFrames({ ...base, unlocks: [{ ...grant, expiresAt: new Date('2026-12-01T00:00:00Z') }] }).has('10')).toBe(true);
    expect(eligibleFrames({ ...base, unlocks: [{ ...grant, expiresAt: new Date('2026-10-01T00:00:00Z') }] }).has('10')).toBe(false);
    expect(eligibleFrames({ ...base, unlocks: [{ ...grant, unlockType: 'shop', expiresAt: null }] }).has('10')).toBe(false);
    expect(eligibleFrames({ ...base }).has('10')).toBe(false);
  });
});
