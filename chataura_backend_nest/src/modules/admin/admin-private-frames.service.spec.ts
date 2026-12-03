import { parseGrantDays } from './admin-private-frames.service';

describe('parseGrantDays', () => {
  it('empty or 0 means never ends', () => {
    for (const v of [undefined, null, '', 0, '0']) expect(parseGrantDays(v)).toBeNull();
  });
  it('whole days from 1 to 3650', () => {
    expect(parseGrantDays(30)).toBe(30);
    expect(parseGrantDays('7')).toBe(7);
    expect(parseGrantDays(3650)).toBe(3650);
  });
  it('refuses the rest', () => {
    for (const v of [-1, 1.5, 3651, 'abc']) expect(() => parseGrantDays(v)).toThrow();
  });
});
