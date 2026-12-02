import { existsSync, promises as fsp } from 'fs';
import { resolve } from 'path';
import { uploadPublicFile } from '../gcs/gcs.storage';
import { assetPublicBase, r2Configured } from '../gcs/asset-store';

const NAME_RE = /^[a-zA-Z0-9._-]+$/;

/**
 * Admin-made catalog files (gifts, themes, banners ...) belong on the CDN, not on the server's disk: the CDN caches them near the
 * phones and the server does not have to send them. Copies one freshly uploaded file (`<PUBLIC_BASE>/uploads/<name>`) to R2 under
 * `admin-uploads/<name>`, deletes the local copy and returns the CDN link. Anything else (R2 not set up, not our upload, copy failed)
 * returns the url unchanged, so an upload never fails because of this step.
 */
export async function moveUploadToR2(url: string | null | undefined): Promise<string | null | undefined> {
  if (!url || !r2Configured()) return url;
  const name = url.split('?')[0].split('/uploads/')[1];
  if (!name || !NAME_RE.test(name)) return url;
  const localPath = resolve(process.cwd(), 'uploads', name);
  if (!existsSync(localPath)) return url;
  try {
    const r = await uploadPublicFile({ localPath, objectPath: `admin-uploads/${name}` });
    await fsp.unlink(localPath).catch(() => undefined);
    return r.url.startsWith(assetPublicBase()) ? r.url : url;
  } catch {
    return url;
  }
}
