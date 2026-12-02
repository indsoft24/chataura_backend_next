import sharp from 'sharp';
import { MediaRejected, makeMotionPhoto, makeThemeImage } from './svip-media';

async function animated(frames: number, size = 120): Promise<Buffer> {
  const raw = Buffer.alloc(size * size * 3 * frames);
  for (let f = 0; f < frames; f++) raw.fill((f * 40) % 255, f * size * size * 3, (f + 1) * size * size * 3);
  return sharp(raw, { raw: { width: size, height: size * frames, channels: 3, pageHeight: size } })
    .webp({ delay: Array(frames).fill(100), loop: 0 })
    .toBuffer();
}

describe('makeMotionPhoto', () => {
  it('turns an animated picture into 256x256, at most 3 s', async () => {
    const out = await makeMotionPhoto(await animated(60));
    const meta = await sharp(out, { animated: true }).metadata();
    expect(meta.width).toBe(256);
    expect(meta.pageHeight ?? meta.height).toBe(256);
    expect(meta.pages).toBeLessThanOrEqual(30);
    expect(meta.pages).toBeGreaterThan(1);
    expect(out.length).toBeLessThan(400 * 1024);
  });
  it('refuses a still picture and non-pictures', async () => {
    const still = await sharp({ create: { width: 50, height: 50, channels: 3, background: '#fff' } }).png().toBuffer();
    await expect(makeMotionPhoto(still)).rejects.toBeInstanceOf(MediaRejected);
    await expect(makeMotionPhoto(Buffer.from('<svg></svg>'))).rejects.toBeInstanceOf(MediaRejected);
  });
});

describe('makeThemeImage', () => {
  it('shrinks a big picture to fit 1080x1920', async () => {
    const big = await sharp({ create: { width: 2400, height: 3000, channels: 3, background: '#4488cc' } }).png().toBuffer();
    const out = await makeThemeImage(big);
    const meta = await sharp(out).metadata();
    expect(meta.format).toBe('webp');
    expect(meta.height).toBeLessThanOrEqual(1920);
    expect(meta.width).toBeLessThanOrEqual(1080);
  });
  it('refuses other files', async () => {
    await expect(makeThemeImage(Buffer.from('hello'))).rejects.toBeInstanceOf(MediaRejected);
  });
});
