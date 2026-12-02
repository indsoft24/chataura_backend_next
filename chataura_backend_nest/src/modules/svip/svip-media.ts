import { execFile } from 'child_process';
import { promises as fsp } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';
import sharp from 'sharp';
import { imageKind } from '../media/image-kind';
import { isMp4Magic, SAFE_INPUT } from '../../worker/video-rules';
import {
  MOTION_MAX_MS,
  MOTION_MAX_OUT_BYTES,
  MOTION_SIZE_PX,
  THEME_MAX_MS,
  THEME_MAX_OUT_BYTES,
  framesWithin,
} from './svip-extras.rules';

const run = promisify(execFile);

export class MediaRejected extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
  }
}

/** First `maxMs` of an animated picture (or the whole still), as sharp input options. */
async function frameLimit(buf: Buffer, maxMs: number) {
  const meta = await sharp(buf, { animated: true }).metadata();
  const pages = meta.pages ?? 1;
  return { pages, keep: framesWithin(meta.delay, pages, maxMs) };
}

/** A short video (mp4 / mov) as a 256x256, 12 fps, 3 s GIF, so the same picture code handles it. */
async function videoToGif(buf: Buffer): Promise<Buffer> {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'svipmotion-'));
  const inp = join(dir, 'in.mp4');
  const out = join(dir, 'out.gif');
  try {
    await fsp.writeFile(inp, buf);
    const s = MOTION_SIZE_PX;
    await run(
      'ffmpeg',
      [
        '-nostdin', '-y', ...SAFE_INPUT, '-i', inp, '-an', '-t', String(MOTION_MAX_MS / 1000),
        '-filter_complex',
        `[0:v]fps=12,scale=${s}:${s}:force_original_aspect_ratio=increase,crop=${s}:${s},split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse`,
        '-loop', '0', out,
      ],
      { timeout: 45_000 },
    );
    return await fsp.readFile(out);
  } catch {
    throw new MediaRejected('VIDEO_UNREADABLE', 'We could not read that video. Try a short MP4');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Animated profile picture: any GIF / animated WebP / short MP4 -> a 256x256 animated WebP, at most 3 s, at most ~400 KB.
 * Anything else, or a picture that does not move, is refused. The input bytes decide the type, never the file name.
 */
export async function makeMotionPhoto(input: Buffer): Promise<Buffer> {
  let buf = input;
  if (isMp4Magic(input)) buf = await videoToGif(input);
  else {
    const kind = imageKind(input);
    if (!kind || kind === 'jpg' || kind === 'png') {
      throw new MediaRejected('NOT_ANIMATED', 'Choose an animated picture (GIF or WebP) or a short video');
    }
  }
  let lim: { pages: number; keep: number };
  try {
    lim = await frameLimit(buf, MOTION_MAX_MS);
  } catch {
    throw new MediaRejected('BAD_FILE', 'We could not read that file');
  }
  if (lim.pages <= 1) throw new MediaRejected('NOT_ANIMATED', 'That picture does not move. Choose an animated one');
  for (const quality of [70, 55, 40, 30]) {
    const out = await sharp(buf, { animated: true, pages: lim.keep, limitInputPixels: 16_000_000 })
      .resize(MOTION_SIZE_PX, MOTION_SIZE_PX, { fit: 'cover' })
      .webp({ quality, effort: 4, loop: 0 })
      .toBuffer();
    if (out.length <= MOTION_MAX_OUT_BYTES) return out;
  }
  throw new MediaRejected('TOO_HEAVY', 'This animation is too detailed. Try a shorter or simpler one');
}

/** Custom room theme: JPG / PNG / WebP (or a short animated GIF / WebP) -> WebP, fits 1080x1920, at most ~700 KB. */
export async function makeThemeImage(input: Buffer): Promise<Buffer> {
  const kind = imageKind(input);
  if (!kind) throw new MediaRejected('BAD_FILE', 'Send a JPG, PNG or WebP picture');
  let lim: { pages: number; keep: number };
  try {
    lim = await frameLimit(input, THEME_MAX_MS);
  } catch {
    throw new MediaRejected('BAD_FILE', 'We could not read that picture');
  }
  for (const quality of [82, 70, 58, 45]) {
    const out = await sharp(input, { animated: lim.pages > 1, pages: lim.keep, limitInputPixels: 40_000_000 })
      .rotate()
      .resize({ width: 1080, height: 1920, fit: 'inside', withoutEnlargement: true })
      .webp({ quality, effort: 4, loop: 0 })
      .toBuffer();
    if (out.length <= THEME_MAX_OUT_BYTES) return out;
  }
  throw new MediaRejected('TOO_HEAVY', 'This picture is too heavy. Try a simpler or smaller one');
}
