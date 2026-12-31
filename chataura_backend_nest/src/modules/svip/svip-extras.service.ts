import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { promises as fsp } from 'fs';
import { resolve } from 'path';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../common/prisma/prisma.service';
import { scanBuffer } from '../../common/av/clam';
import { assertNotExplicit } from '../../common/av/nsfw';
import { deleteR2ByUrl, putR2Buffer, r2Configured } from '../../common/gcs/asset-store';
import { Prisma } from '@prisma/client';
import { assertSvipLevel } from './svip-gates';
import { MediaRejected, makeMotionPhoto, makeThemeImage } from './svip-media';
import {
  MAX_CUSTOM_THEMES,
  MOTION_MAX_UPLOAD_BYTES,
  SVIP_EXTRAS_LEVEL,
  THEME_MAX_UPLOAD_BYTES,
  checkVipIdFormat,
  cleanThemeName,
  extrasActive,
  nextThemeSlot,
} from './svip-extras.rules';

const bad = (code: string, message: string) => new BadRequestException({ success: false, error: { code, message } });

/** SVIP 3: own colourful ID, animated profile picture (admin approved), two permanent custom room themes (admin approved). */
@Injectable()
export class SvipExtrasService {
  private readonly logger = new Logger(SvipExtrasService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  // ---------------------------------------------------------------- files
  /** R2 in production; the server's uploads folder when R2 is not configured (dev / tests). */
  private async storeFile(buf: Buffer, objectPath: string): Promise<string> {
    if (r2Configured()) return putR2Buffer({ body: buf, objectPath, contentType: 'image/webp' });
    const dir = resolve(process.cwd(), 'uploads');
    await fsp.mkdir(dir, { recursive: true });
    const name = objectPath.replace(/[^a-zA-Z0-9._-]/g, '_');
    await fsp.writeFile(resolve(dir, name), buf);
    const base = this.config.get<string>('PUBLIC_BASE_URL', 'http://localhost:3000').replace(/\/+$/, '');
    return `${base}/uploads/${name}`;
  }

  private async removeFile(url: string | null | undefined) {
    if (!url) return;
    try {
      if (await deleteR2ByUrl(url)) return;
      const m = /\/uploads\/([a-zA-Z0-9._-]+)$/.exec(url);
      if (m) await fsp.unlink(resolve(process.cwd(), 'uploads', m[1])).catch(() => undefined);
    } catch (e) {
      this.logger.warn(`could not delete ${url}: ${(e as Error).message}`);
    }
  }

  private async readUpload(req: { file?: () => Promise<any> }, maxBytes: number): Promise<{ buf: Buffer; fields: Record<string, string> }> {
    if (typeof req.file !== 'function') throw bad('NO_FILE', 'Choose a file');
    const part = await req.file();
    if (!part) throw bad('NO_FILE', 'Choose a file');
    const buf: Buffer = await part.toBuffer();
    if (buf.length === 0) throw bad('NO_FILE', 'Choose a file');
    if (buf.length > maxBytes) throw bad('TOO_BIG', `That file is too big (max ${Math.round(maxBytes / 1048576)} MB)`);
    const fields: Record<string, string> = {};
    for (const [k, v] of Object.entries(part.fields ?? {})) {
      const val = (v as any)?.value;
      if (typeof val === 'string') fields[k] = val;
    }
    if ((await scanBuffer(buf)) === 'infected') throw bad('INFECTED', 'This file was blocked');
    await assertNotExplicit(buf);
    return { buf, fields };
  }

  private rejectMapped(e: unknown): never {
    if (e instanceof MediaRejected) throw bad(e.code, e.message);
    throw e;
  }

  // ---------------------------------------------------------------- overview
  async overview(userId: bigint) {
    const [, svip, motion, themes] = await Promise.all([
      Promise.resolve(null),
      this.prisma.userSvip.findUnique({ where: { userId }, select: { level: true, status: true, motionAvatarUrl: true, vipId: true } }),
      this.prisma.svipMotionPhoto.findUnique({ where: { userId } }),
      this.prisma.roomTheme.findMany({ where: { ownerUserId: userId, status: { not: 'rejected' } }, orderBy: { slot: 'asc' } }),
    ]);
    const eligible = extrasActive(svip);
    return {
      eligible,
      required_level: SVIP_EXTRAS_LEVEL,
      own_id: svip?.vipId ?? null,
      has_own_id: !!svip?.vipId,
      motion: {
        status: motion?.status === 'pending' ? 'pending' : motion?.status === 'rejected' ? 'rejected' : svip?.motionAvatarUrl ? 'approved' : 'none',
        url: svip?.motionAvatarUrl ?? null,
        reject_reason: motion?.status === 'rejected' ? motion.rejectReason : null,
      },
      themes: themes.map((t) => this.themeJson(t)),
      themes_max: MAX_CUSTOM_THEMES,
      themes_used: themes.length,
    };
  }

  private themeJson(t: { id: bigint; name: string; imageUrl: string | null; status: string; slot: number | null; rejectReason: string | null }) {
    return { id: Number(t.id), slot: t.slot, name: t.name, image_url: t.imageUrl, status: t.status, reject_reason: t.rejectReason };
  }

  // ---------------------------------------------------------------- own ID
  /**
   * Is this number free as an own (show-only) ID? It must not be another member's own ID, and must not equal anyone's real
   * public ID or account number, so nobody can pose as someone else. Never reveals who holds it.
   */
  private async idTaken(db: Pick<PrismaService, 'user' | 'userSvip'>, id: string, exceptUserId?: bigint): Promise<boolean> {
    const own = await db.userSvip.findFirst({ where: { vipId: id, ...(exceptUserId ? { userId: { not: exceptUserId } } : {}) }, select: { userId: true } });
    if (own) return true;
    const real = await db.user.findFirst({ where: { OR: [{ displayId: id }, ...(id.length <= 18 ? [{ id: BigInt(id) }] : [])] }, select: { id: true } });
    return !!real;
  }

  async checkVipId(userId: bigint, raw: unknown) {
    const f = checkVipIdFormat(raw);
    if (!f.ok) return { available: false, code: f.code, message: f.message };
    if (await this.idTaken(this.prisma, f.id, userId)) {
      return { available: false, code: 'ID_TAKEN', message: 'This ID is already taken. Choose another ID' };
    }
    return { available: true, id: f.id };
  }

  /** Set the member's own ID. Once only; the unique index decides if two people race for the same number. */
  async setVipId(userId: bigint, raw: unknown) {
    const f = checkVipIdFormat(raw);
    if (!f.ok) throw bad(f.code, f.message);
    const id = f.id;
    const taken = () => new ConflictException({ success: false, error: { code: 'ID_TAKEN', message: 'This ID is already taken. Choose another ID' } });
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`svip_${userId}`}))`;
        await assertSvipLevel(tx, userId, SVIP_EXTRAS_LEVEL, 'choose your own ID');
        const row = await tx.userSvip.findUnique({ where: { userId }, select: { vipId: true } });
        if (row?.vipId) {
          throw new ConflictException({ success: false, error: { code: 'ID_ALREADY_SET', message: 'You already chose your own ID. It cannot be changed' } });
        }
        if (await this.idTaken(tx as never, id)) throw taken();
        await tx.userSvip.update({ where: { userId }, data: { vipId: id } });
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw taken();
      throw e;
    }
    return { own_id: id };
  }

  // ---------------------------------------------------------------- animated picture
  async submitMotion(userId: bigint, req: { file?: () => Promise<any> }) {
    await assertSvipLevel(this.prisma, userId, SVIP_EXTRAS_LEVEL, 'use an animated profile picture');
    const { buf } = await this.readUpload(req, MOTION_MAX_UPLOAD_BYTES);
    let out: Buffer;
    try {
      out = await makeMotionPhoto(buf);
    } catch (e) {
      this.rejectMapped(e);
    }
    const url = await this.storeFile(out, `svip/user/motion/pending_${userId}_${Date.now()}.webp`);
    const prev = await this.prisma.svipMotionPhoto.findUnique({ where: { userId } });
    await this.prisma.svipMotionPhoto.upsert({
      where: { userId },
      create: { userId, pendingUrl: url, status: 'pending' },
      update: { pendingUrl: url, status: 'pending', rejectReason: null, createdAt: new Date(), reviewedAt: null, reviewedBy: null },
    });
    await this.removeFile(prev?.pendingUrl);
    return { status: 'pending' };
  }

  /** The member takes their own animated picture off (also the pending one). */
  async removeMotion(userId: bigint) {
    const [svip, pend] = await Promise.all([
      this.prisma.userSvip.findUnique({ where: { userId }, select: { motionAvatarUrl: true } }),
      this.prisma.svipMotionPhoto.findUnique({ where: { userId } }),
    ]);
    await this.prisma.userSvip.updateMany({ where: { userId }, data: { motionAvatarUrl: null } });
    await this.prisma.svipMotionPhoto.deleteMany({ where: { userId } });
    await this.removeFile(svip?.motionAvatarUrl);
    await this.removeFile(pend?.pendingUrl);
    return { status: 'none' };
  }

  // ---------------------------------------------------------------- custom room themes
  async submitTheme(userId: bigint, req: { file?: () => Promise<any> }) {
    await assertSvipLevel(this.prisma, userId, SVIP_EXTRAS_LEVEL, 'add your own room theme');
    const { buf, fields } = await this.readUpload(req, THEME_MAX_UPLOAD_BYTES);
    const name = cleanThemeName(fields.name) || 'My theme';
    let out: Buffer;
    try {
      out = await makeThemeImage(buf);
    } catch (e) {
      this.rejectMapped(e);
    }
    const url = await this.storeFile(out, `svip/user/themes/${userId}_${Date.now()}.webp`);
    try {
      const row = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`svip_${userId}`}))`;
        const held = await tx.roomTheme.findMany({ where: { ownerUserId: userId, status: { not: 'rejected' } }, select: { slot: true } });
        const slot = nextThemeSlot(held.map((h) => h.slot));
        if (!slot) throw new ConflictException({ success: false, error: { code: 'THEMES_FULL', message: 'You already added 2 themes. That is the limit' } });
        return tx.roomTheme.create({
          data: { name, imageUrl: url, coinCost: 0, isActive: false, ownerUserId: userId, status: 'pending', slot },
        });
      });
      return { theme: this.themeJson(row) };
    } catch (e) {
      await this.removeFile(url); // the 3rd upload (or a race) must not leave a file behind
      throw e;
    }
  }

  // ---------------------------------------------------------------- admin review
  async adminPending() {
    const [motion, themes] = await Promise.all([
      this.prisma.svipMotionPhoto.findMany({ where: { status: 'pending' }, orderBy: { createdAt: 'asc' }, take: 100 }),
      this.prisma.roomTheme.findMany({ where: { ownerUserId: { not: null }, status: 'pending' }, orderBy: { createdAt: 'asc' }, take: 100 }),
    ]);
    const ids = [...new Set([...motion.map((m) => m.userId), ...themes.map((t) => t.ownerUserId!)])];
    const users = await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, displayId: true, name: true, displayName: true } });
    const by = new Map(users.map((u) => [u.id.toString(), u]));
    const who = (id: bigint) => {
      const u = by.get(id.toString());
      return { user_id: id.toString(), display_id: u?.displayId ?? null, name: u?.displayName || u?.name || null };
    };
    return {
      motion: motion.map((m) => ({ ...who(m.userId), url: m.pendingUrl, submitted_at: m.createdAt })),
      themes: themes.map((t) => ({ ...who(t.ownerUserId!), id: Number(t.id), name: t.name, url: t.imageUrl, slot: t.slot, submitted_at: t.createdAt })),
    };
  }

  /** Items that are live right now (approved): super admin can take any of them down. */
  async adminLive() {
    const [motion, themes] = await Promise.all([
      this.prisma.userSvip.findMany({ where: { motionAvatarUrl: { not: null } }, select: { userId: true, motionAvatarUrl: true }, take: 200 }),
      this.prisma.roomTheme.findMany({ where: { ownerUserId: { not: null }, status: 'approved' }, orderBy: { id: 'desc' }, take: 200 }),
    ]);
    const ids = [...new Set([...motion.map((m) => m.userId), ...themes.map((t) => t.ownerUserId!)])];
    const users = await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, displayId: true, name: true, displayName: true } });
    const by = new Map(users.map((u) => [u.id.toString(), u]));
    const who = (id: bigint) => {
      const u = by.get(id.toString());
      return { user_id: id.toString(), display_id: u?.displayId ?? null, name: u?.displayName || u?.name || null };
    };
    return {
      motion: motion.map((m) => ({ ...who(m.userId), url: m.motionAvatarUrl })),
      themes: themes.map((t) => ({ ...who(t.ownerUserId!), id: Number(t.id), name: t.name, url: t.imageUrl, slot: t.slot })),
    };
  }

  async adminApproveMotion(adminId: bigint, userId: bigint) {
    const pend = await this.prisma.svipMotionPhoto.findUnique({ where: { userId } });
    if (!pend || pend.status !== 'pending' || !pend.pendingUrl) throw new NotFoundException('Nothing to approve');
    const svip = await this.prisma.userSvip.findUnique({ where: { userId }, select: { level: true, status: true, motionAvatarUrl: true } });
    if (!extrasActive(svip)) {
      await this.removeFile(pend.pendingUrl);
      await this.prisma.svipMotionPhoto.delete({ where: { userId } });
      throw bad('SVIP_ENDED', 'This member no longer has SVIP 3. The picture was deleted');
    }
    await this.prisma.$transaction([
      this.prisma.userSvip.update({ where: { userId }, data: { motionAvatarUrl: pend.pendingUrl } }),
      this.prisma.svipMotionPhoto.delete({ where: { userId } }),
    ]);
    await this.removeFile(svip!.motionAvatarUrl); // the picture it replaces
    return { ok: true, reviewed_by: adminId.toString() };
  }

  async adminRejectMotion(adminId: bigint, userId: bigint, reason: unknown) {
    const pend = await this.prisma.svipMotionPhoto.findUnique({ where: { userId } });
    if (!pend || pend.status !== 'pending') throw new NotFoundException('Nothing to reject');
    await this.removeFile(pend.pendingUrl);
    await this.prisma.svipMotionPhoto.update({
      where: { userId },
      data: { status: 'rejected', pendingUrl: null, rejectReason: String(reason ?? '').slice(0, 200) || 'Not allowed', reviewedBy: adminId, reviewedAt: new Date() },
    });
    return { ok: true };
  }

  /** Super admin: take a live animated picture down (abuse). */
  async adminRemoveMotion(userId: bigint) {
    return this.removeMotion(userId);
  }

  async adminApproveTheme(adminId: bigint, id: bigint) {
    const t = await this.prisma.roomTheme.findUnique({ where: { id } });
    if (!t || t.ownerUserId == null || t.status !== 'pending') throw new NotFoundException('Nothing to approve');
    await this.prisma.roomTheme.update({ where: { id }, data: { status: 'approved', isActive: false, reviewedBy: adminId, reviewedAt: new Date(), rejectReason: null } });
    return { ok: true };
  }

  async adminRejectTheme(adminId: bigint, id: bigint, reason: unknown) {
    const t = await this.prisma.roomTheme.findUnique({ where: { id } });
    if (!t || t.ownerUserId == null || t.status !== 'pending') throw new NotFoundException('Nothing to reject');
    // the slot becomes free again (partial unique index ignores 'rejected'); the file goes away
    await this.prisma.roomTheme.update({
      where: { id },
      data: { status: 'rejected', imageUrl: null, rejectReason: String(reason ?? '').slice(0, 200) || 'Not allowed', reviewedBy: adminId, reviewedAt: new Date() },
    });
    await this.removeFile(t.imageUrl);
    return { ok: true };
  }

  /** Super admin: take an approved custom theme down. The member's slot stays used. */
  async adminRemoveTheme(adminId: bigint, id: bigint) {
    const t = await this.prisma.roomTheme.findUnique({ where: { id } });
    if (!t || t.ownerUserId == null) throw new NotFoundException('Theme not found');
    await this.prisma.$transaction([
      this.prisma.room.updateMany({ where: { themeId: id }, data: { themeId: null } }),
      this.prisma.roomTheme.update({ where: { id }, data: { status: 'removed', imageUrl: null, reviewedBy: adminId, reviewedAt: new Date() } }),
    ]);
    await this.removeFile(t.imageUrl);
    return { ok: true };
  }

  // ---------------------------------------------------------------- clean-up
  /**
   * Hourly: a member whose SVIP 3 ended (expired, below level 3, or gone) loses the own ID and the
   * animated picture (the real 7-digit ID was never changed); nothing stays behind in the database or in storage. Custom themes stay on the account (they are
   * permanent) but rooms using them go back to the default.
   */
  @Cron('35 * * * *')
  async cleanup() {
    try {
      await this.cleanupOwnIds();
      await this.cleanupMotion();
      await this.cleanupThemesInUse();
    } catch (e) {
      this.logger.error(`SVIP 3 clean-up failed: ${(e as Error).message}`);
    }
  }

  /** Own IDs of members without an active SVIP 3 are deleted, so the number is free for anyone again. */
  async cleanupOwnIds(): Promise<number> {
    const rows = await this.prisma.userSvip.findMany({ where: { vipId: { not: null } }, select: { userId: true, level: true, status: true } });
    const gone = rows.filter((r) => !extrasActive(r)).map((r) => r.userId);
    if (gone.length === 0) return 0;
    const r = await this.prisma.userSvip.updateMany({ where: { userId: { in: gone } }, data: { vipId: null } });
    return r.count;
  }

  async cleanupMotion(): Promise<number> {
    const live = await this.prisma.userSvip.findMany({
      where: { motionAvatarUrl: { not: null } },
      select: { userId: true, level: true, status: true, motionAvatarUrl: true },
    });
    let n = 0;
    for (const r of live) {
      if (extrasActive(r)) continue;
      await this.prisma.userSvip.update({ where: { userId: r.userId }, data: { motionAvatarUrl: null } });
      await this.removeFile(r.motionAvatarUrl);
      n++;
    }
    const pending = await this.prisma.svipMotionPhoto.findMany();
    for (const p of pending) {
      const svip = await this.prisma.userSvip.findUnique({ where: { userId: p.userId }, select: { level: true, status: true } });
      if (extrasActive(svip) && p.status === 'pending') continue;
      if (p.status === 'rejected' && extrasActive(svip) && Date.now() - p.createdAt.getTime() < 7 * 864e5) continue; // keep the "rejected" note a week
      await this.removeFile(p.pendingUrl);
      await this.prisma.svipMotionPhoto.delete({ where: { userId: p.userId } });
      n++;
    }
    return n;
  }

  async cleanupThemesInUse(): Promise<number> {
    const themes = await this.prisma.roomTheme.findMany({ where: { ownerUserId: { not: null }, status: 'approved' }, select: { id: true, ownerUserId: true } });
    let n = 0;
    for (const t of themes) {
      const svip = await this.prisma.userSvip.findUnique({ where: { userId: t.ownerUserId! }, select: { level: true, status: true } });
      if (extrasActive(svip)) continue;
      const r = await this.prisma.room.updateMany({ where: { themeId: t.id }, data: { themeId: null } });
      n += r.count;
    }
    return n;
  }
}
