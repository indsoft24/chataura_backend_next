import sharp from 'sharp';
import { isExplicit, looksExplicit, nsfwReady } from './nsfw';

describe('nsfw check', () => {
  it('flags a strong exposed class and ignores weak or other classes', () => {
    const boxes = 5;
    const mk = (cls: number, v: number) => {
      const a = new Float32Array((4 + 18) * boxes);
      a[(4 + cls) * boxes + 2] = v;
      return a;
    };
    expect(isExplicit(mk(4, 0.9), boxes)).toBe(true); // female genitalia exposed
    expect(isExplicit(mk(4, 0.2), boxes)).toBe(false); // too weak
    expect(isExplicit(mk(1, 0.99), boxes)).toBe(false); // a face is fine
  });

  it('loads the model and passes a plain picture', async () => {
    expect(await nsfwReady()).toBe(true);
    const img = await sharp({ create: { width: 400, height: 300, channels: 3, background: '#88aa44' } }).jpeg().toBuffer();
    expect(await looksExplicit(img)).toBe(false);
  }, 60_000);
});
