import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';

const bad = (code: string, message: string) => new BadRequestException({ success: false, error: { code, message } });

/** Days: empty / 0 = no end date. Anything else must be a whole number of days, 1 to 3650. */
export function parseGrantDays(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '' || Number(raw) === 0) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 3650) throw bad('INVALID_DAYS', 'Days must be a whole number from 1 to 3650, or empty for no end date');
  return n;
}

/** Private frames: an admin gives a frame to one member; only that member can wear it. Optional end date (default: never ends). */
@Injectable()
export class AdminPrivateFramesService {
  constructor(private readonly prisma: PrismaService) {}

  /** Public 7-digit ID (or an own SVIP ID is NOT accepted: it is show-only) or the account number. */
  async findUser(q: string) {
    const clean = String(q ?? '').trim();
    if (!clean) return { users: [] };
    const users = await this.prisma.user.findMany({
      where: {
        deletedAt: null,
        OR: [{ displayId: clean }, ...(/^\d{1,18}$/.test(clean) ? [{ id: BigInt(clean) }] : []), { email: { equals: clean, mode: 'insensitive' as const } }],
      },
      select: { id: true, displayId: true, name: true, displayName: true, avatarUrl: true },
      take: 5,
    });
    return { users: users.map((u) => ({ id: u.id.toString(), display_id: u.displayId, name: u.displayName || u.name, avatar_url: u.avatarUrl })) };
  }

  async frames() {
    const rows = await this.prisma.frame.findMany({
      where: { category: 'private' },
      orderBy: { id: 'desc' },
      include: { _count: { select: { unlocks: true } } },
    });
    return {
      frames: rows.map((f) => ({
        id: Number(f.id), name: f.name, is_active: f.isActive, image_url: f.imageUrl, animation_url: f.animationUrl,
        holders: f._count.unlocks,
      })),
    };
  }

  async holders(frameId: bigint) {
    const rows = await this.prisma.userUnlockedFrame.findMany({
      where: { frameId },
      orderBy: { unlockedAt: 'desc' },
      include: { user: { select: { id: true, displayId: true, name: true, displayName: true, avatarUrl: true } } },
      take: 500,
    });
    const now = Date.now();
    return {
      holders: rows.map((r) => ({
        user_id: r.userId.toString(), display_id: r.user.displayId, name: r.user.displayName || r.user.name, avatar_url: r.user.avatarUrl,
        given_at: r.unlockedAt, expires_at: r.expiresAt, expired: !!r.expiresAt && r.expiresAt.getTime() <= now,
      })),
    };
  }

  private async privateFrame(frameId: bigint) {
    const f = await this.prisma.frame.findUnique({ where: { id: frameId } });
    if (!f || f.category !== 'private') throw new NotFoundException({ success: false, error: { code: 'NOT_PRIVATE', message: 'This is not a private frame' } });
    return f;
  }

  /** Give (or renew) a private frame. `days` empty = never ends. Giving again replaces the end date. */
  async grant(adminId: bigint, frameId: bigint, userId: bigint, days: unknown) {
    const f = await this.privateFrame(frameId);
    if (!f.isActive) throw bad('FRAME_OFF', 'This frame is switched off');
    const user = await this.prisma.user.findFirst({ where: { id: userId, deletedAt: null }, select: { id: true } });
    if (!user) throw new NotFoundException({ success: false, error: { code: 'USER_NOT_FOUND', message: 'User not found' } });
    const d = parseGrantDays(days);
    const expiresAt = d ? new Date(Date.now() + d * 86_400_000) : null;
    await this.prisma.userUnlockedFrame.upsert({
      where: { userId_frameId: { userId, frameId } },
      create: { userId, frameId, coinsPaid: 0, unlockType: 'private', expiresAt, durationDays: d },
      update: { unlockType: 'private', expiresAt, durationDays: d, unlockedAt: new Date() },
    });
    return { ok: true, expires_at: expiresAt, granted_by: adminId.toString() };
  }

  /** Take it back. If the member wears it right now, they go back to no frame at once (others see it on their next load). */
  async revoke(frameId: bigint, userId: bigint) {
    await this.privateFrame(frameId);
    await this.prisma.userUnlockedFrame.deleteMany({ where: { userId, frameId } });
    await this.prisma.user.updateMany({ where: { id: userId, selectedFrameId: frameId }, data: { selectedFrameId: null } });
    await this.prisma.user.updateMany({ where: { id: userId, selectedRoleFrameId: frameId }, data: { selectedRoleFrameId: null } });
    return { ok: true };
  }
}
