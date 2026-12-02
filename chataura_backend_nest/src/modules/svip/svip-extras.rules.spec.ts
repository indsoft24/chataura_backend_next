import { checkVipIdFormat, extrasActive, framesWithin, nextThemeSlot, cleanThemeName } from './svip-extras.rules';

describe('own ID format', () => {
  it('accepts 8 to 10 digits', () => {
    for (const v of ['12345678', '88888888', '1234567890', ' 99999999 ']) expect(checkVipIdFormat(v).ok).toBe(true);
  });
  it('refuses short, long, letters, leading zero', () => {
    expect(checkVipIdFormat('1234567')).toMatchObject({ ok: false, code: 'ID_LENGTH' });
    expect(checkVipIdFormat('12345678901')).toMatchObject({ ok: false, code: 'ID_LENGTH' });
    expect(checkVipIdFormat('12ab5678')).toMatchObject({ ok: false, code: 'ID_DIGITS_ONLY' });
    expect(checkVipIdFormat('01234567')).toMatchObject({ ok: false, code: 'ID_FORMAT' });
    expect(checkVipIdFormat('')).toMatchObject({ ok: false });
  });
});

describe('theme slots', () => {
  it('gives slot 1, then 2, then nothing', () => {
    expect(nextThemeSlot([])).toBe(1);
    expect(nextThemeSlot([1])).toBe(2);
    expect(nextThemeSlot([2])).toBe(1);
    expect(nextThemeSlot([1, 2])).toBeNull();
  });
  it('cleans the name', () => {
    expect(cleanThemeName('  My   room  ')).toBe('My room');
    expect(cleanThemeName('x'.repeat(100)).length).toBe(40);
  });
});

describe('frames within 3 seconds', () => {
  it('keeps the first frames that fit', () => {
    expect(framesWithin(Array(60).fill(100), 60, 3000)).toBe(30);
    expect(framesWithin([100, 100, 100], 3, 3000)).toBe(3);
  });
  it('treats a 0 delay as 100 ms and always keeps one frame', () => {
    expect(framesWithin(Array(60).fill(0), 60, 3000)).toBe(30);
    expect(framesWithin([5000, 100], 2, 3000)).toBe(1);
  });
});

describe('extras active', () => {
  it('needs SVIP 3+ that has not expired', () => {
    expect(extrasActive({ level: 3, status: 'active' })).toBe(true);
    expect(extrasActive({ level: 3, status: 'grace' })).toBe(true);
    expect(extrasActive({ level: 2, status: 'active' })).toBe(false);
    expect(extrasActive({ level: 3, status: 'expired' })).toBe(false);
    expect(extrasActive(null)).toBe(false);
  });
});
