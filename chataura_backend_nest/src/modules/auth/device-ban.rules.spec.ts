import { canonicalEmail, phoneIds } from './device-ban.rules';

describe('device ban rules', () => {
  it('treats Gmail dot and plus variants as one mailbox', () => {
    expect(canonicalEmail('A.B.C+spam@Gmail.com')).toBe('abc@gmail.com');
    expect(canonicalEmail('abc@googlemail.com')).toBe('abc@gmail.com');
    expect(canonicalEmail(' a.b+x@yahoo.com ')).toBe('a.b@yahoo.com');
  });
  it('lists the phone ids once', () => {
    expect(phoneIds('a1', null)).toEqual(['a1']);
    expect(phoneIds('a1', 'a1')).toEqual(['a1']);
    expect(phoneIds(null, 'd2')).toEqual(['d2']);
    expect(phoneIds('a1', 'd2')).toEqual(['a1', 'd2']);
  });
});
