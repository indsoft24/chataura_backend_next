import { readFileSync } from 'fs';
import { BadRequestException } from '@nestjs/common';
import { resolve } from 'path';
import sharp from 'sharp';

/**
 * Nude / adult picture check: NudeNet 320n (12 MB, ONNX, wasm so it runs on alpine) finds exposed body parts.
 * Fails OPEN (returns false) when the model cannot load or the picture cannot be read, like the virus scan.
 * Switch off with NSFW_CHECK=off. Needs one CPU thread, ~100 ms per picture.
 */
const SIZE = 320;
// Owner's rule: block only an uncovered breast (nipple), genitals or anus. Shirtless men, cleavage, swimwear, bare back / buttocks pass.
// class ids in the model's output: 3 female breast exposed, 4 female genitalia exposed, 6 anus exposed, 14 male genitalia exposed
const BLOCKED = new Map<number, number>([[3, 0.6], [4, 0.5], [6, 0.5], [14, 0.5]]);

let session: Promise<any> | null = null;
function load() {
  session ??= (async () => {
    const ort = require('onnxruntime-web/wasm'); // eslint-disable-line @typescript-eslint/no-require-imports
    ort.env.wasm.numThreads = 1;
    return { ort, s: await ort.InferenceSession.create(readFileSync(resolve(process.cwd(), 'models/nudenet-320n.onnx')), { executionProviders: ['wasm'] }) };
  })().catch((e) => {
    session = null;
    throw e;
  });
  return session;
}

/** Pure part, tested: true when any blocked class scores over its limit. Output is [1, 4 + 18 classes, 2100 boxes]. */
export function isExplicit(out: Float32Array | number[], boxes = 2100): boolean {
  for (const [cls, limit] of BLOCKED) {
    const base = (4 + cls) * boxes;
    for (let i = 0; i < boxes; i++) if (out[base + i] >= limit) return true;
  }
  return false;
}

export async function looksExplicit(buf: Buffer): Promise<boolean> {
  if (process.env.NSFW_CHECK === 'off') return false;
  try {
    const { ort, s } = await load();
    // square canvas, picture top-left, black fill (same as NudeNet), RGB 0..1, planar
    const raw = await sharp(buf)
      .rotate()
      .removeAlpha()
      .resize({ width: SIZE, height: SIZE, fit: 'contain', position: 'left top', background: '#000' })
      .raw()
      .toBuffer();
    const data = new Float32Array(3 * SIZE * SIZE);
    const px = SIZE * SIZE;
    for (let i = 0; i < px; i++) {
      data[i] = raw[i * 3] / 255;
      data[px + i] = raw[i * 3 + 1] / 255;
      data[2 * px + i] = raw[i * 3 + 2] / 255;
    }
    const res = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', data, [1, 3, SIZE, SIZE]) });
    const out = res[s.outputNames[0]];
    return isExplicit(out.data as Float32Array, out.dims[2]);
  } catch {
    return false;
  }
}

/** For the startup log and the test: true when the model loaded. */
export const nsfwReady = () => load().then(() => true, () => false);

/** Throws a clear 400 when the picture shows nudity; every user picture upload calls this. */
export async function assertNotExplicit(buf: Buffer): Promise<void> {
  if (await looksExplicit(buf)) {
    throw new BadRequestException({
      success: false,
      error: { code: 'ADULT_IMAGE', message: 'This picture is not allowed. Adult or nude pictures cannot be uploaded' },
    });
  }
}
