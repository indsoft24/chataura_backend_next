import { roomCoverFromInput } from './room-cover';

describe('roomCoverFromInput', () => {
  const base = 'https://chataura.in/test';
  it('accepts our own processed upload', () => {
    expect(roomCoverFromInput(`${base}/uploads/1700_room.webp`, base)).toBe(`${base}/uploads/1700_room.webp`);
  });
  it('clears on empty string, ignores missing', () => {
    expect(roomCoverFromInput('', base)).toBeNull();
    expect(roomCoverFromInput(undefined, base)).toBeUndefined();
  });
  it.each([
    'https://evil.example/x.png',
    'javascript:alert(1)',
    `${base}/uploads/../secrets.png`,
    `${base}/uploads/a/b.png`,
    `${base}/uploads/x.svg`,
    `${base}/uploads/x.html`,
    `${base}.evil.com/uploads/x.png`,
    `${base}/uploads/x.png?y=<script>`,
    42,
  ])('refuses %p', (bad) => {
    expect(roomCoverFromInput(bad, base)).toBe(false);
  });
});
