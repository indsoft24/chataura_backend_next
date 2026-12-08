import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';
import { PrismaService } from '../../common/prisma/prisma.service';

/** At most this many test phones at once, so a leaked panel session cannot open the door wide. */
export const MAX_TEST_DEVICES = 20;
export const TEST_DEVICE_DAYS = [30, 90, 180] as const;

/**
 * Team test phones (admin panel, superadmin only). On them the per-phone rules (accounts per phone,
 * referral "first account on this phone" / "same phone as the inviter") are skipped.
 * Hard to abuse: both phone ids must match, each row expires, and each row carries an HMAC made with
 * a server-only secret, so a row added straight into the database is ignored. The app never sees the list.
 */
@Injectable()
export class TestDevicesService {
  private readonly logger = new Logger(TestDevicesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  private sign(deviceId: string, drmId: string, expiresAt: Date, addedBy: bigint): string {
    const key = createHmac('sha256', this.config.get<string>('JWT_SECRET', 'change-me-to-a-long-random-secret'))
      .update('test-devices-v1')
      .digest();
    return createHmac('sha256', key).update(`${deviceId}|${drmId}|${expiresAt.toISOString()}|${addedBy}`).digest('hex');
  }

  private signatureOk(row: { deviceId: string; drmId: string; expiresAt: Date; addedBy: bigint; signature: string }): boolean {
    const want = Buffer.from(this.sign(row.deviceId, row.drmId, row.expiresAt, row.addedBy), 'hex');
    const got = Buffer.from(row.signature, 'hex');
    return got.length === want.length && timingSafeEqual(got, want);
  }

  /** True only when this exact phone (both ids) is on the live, correctly signed list. */
  async isTestPhone(deviceId: string | null | undefined, drmId: string | null | undefined): Promise<boolean> {
    if (!deviceId || !drmId) return false;
    const rows = await this.prisma.testDevice.findMany({
      where: { deviceId, drmId, removedAt: null, expiresAt: { gt: new Date() } },
    });
    for (const r of rows) {
      if (this.signatureOk(r)) {
        this.logger.log(`test phone rules skipped: entry ${r.id} (${r.label})`);
        return true;
      }
      this.logger.error(`test_devices row ${r.id} has a bad signature: ignored (not added through the panel?)`);
    }
    return false;
  }

  /** True when any phone this account has used is a test phone. */
  async userOnTestPhone(userId: bigint): Promise<boolean> {
    const devices = await this.prisma.authDevice.findMany({
      where: { userId, drmId: { not: null } },
      select: { deviceId: true, drmId: true },
    });
    for (const d of devices) if (await this.isTestPhone(d.deviceId, d.drmId)) return true;
    return false;
  }

  async list() {
    const rows = await this.prisma.testDevice.findMany({ orderBy: { id: 'desc' }, take: 200 });
    const now = new Date();
    return rows.map((r) => ({
      id: Number(r.id),
      label: r.label,
      from_user_id: r.fromUserId ? Number(r.fromUserId) : null,
      added_by: Number(r.addedBy),
      created_at: r.createdAt,
      expires_at: r.expiresAt,
      removed_at: r.removedAt,
      removed_by: r.removedBy ? Number(r.removedBy) : null,
      // Ids are shown shortened only; the panel never needs them in full.
      device: `${r.deviceId.slice(0, 6)}…`,
      status: r.removedAt ? 'removed' : r.expiresAt <= now ? 'expired' : this.signatureOk(r) ? 'active' : 'invalid',
    }));
  }

  /** Phones an account has used, for picking one to add (ids are never typed by hand). */
  async devicesOfUser(userId: bigint) {
    const rows = await this.prisma.authDevice.findMany({
      where: { userId },
      orderBy: { lastSeenAt: 'desc' },
      take: 20,
    });
    return rows.map((d) => ({
      auth_device_id: Number(d.id),
      device: `${d.deviceId.slice(0, 6)}…`,
      has_second_id: !!d.drmId,
      first_seen_at: d.firstSeenAt,
      last_seen_at: d.lastSeenAt,
    }));
  }

  async add(adminId: bigint, body: { auth_device_id?: unknown; label?: unknown; days?: unknown }) {
    const label = String(body.label ?? '').trim().slice(0, 80);
    const days = Number(body.days ?? 90);
    if (!label) throw this.bad('Give the phone a name (for example "Rahul test phone").');
    if (!(TEST_DEVICE_DAYS as readonly number[]).includes(days)) throw this.bad('Choose 30, 90 or 180 days.');
    let authDeviceId: bigint;
    try {
      authDeviceId = BigInt(String(body.auth_device_id));
    } catch {
      throw this.bad('Pick a phone from the list.');
    }
    const d = await this.prisma.authDevice.findUnique({ where: { id: authDeviceId } });
    if (!d) throw this.bad('That phone was not found.');
    if (!d.drmId) {
      throw this.bad('This phone has not opened the new app version yet. Log in once with the latest app on it, then add it.');
    }
    const active = await this.prisma.testDevice.count({ where: { removedAt: null, expiresAt: { gt: new Date() } } });
    if (active >= MAX_TEST_DEVICES) throw this.bad(`At most ${MAX_TEST_DEVICES} test phones. Remove one first.`);
    if (await this.isTestPhone(d.deviceId, d.drmId)) throw this.bad('This phone is already on the list.');

    const expiresAt = new Date(Date.now() + days * 86_400_000);
    const row = await this.prisma.testDevice.create({
      data: {
        deviceId: d.deviceId,
        drmId: d.drmId,
        label,
        fromUserId: d.userId,
        addedBy: adminId,
        expiresAt,
        signature: this.sign(d.deviceId, d.drmId, expiresAt, adminId),
      },
    });
    this.logger.warn(`test phone added: entry ${row.id} "${label}" by admin ${adminId} for ${days} days`);
    return { id: Number(row.id) };
  }

  async remove(adminId: bigint, id: bigint) {
    const n = await this.prisma.testDevice.updateMany({
      where: { id, removedAt: null },
      data: { removedAt: new Date(), removedBy: adminId },
    });
    if (n.count === 0) throw this.bad('Already removed.');
    this.logger.warn(`test phone removed: entry ${id} by admin ${adminId}`);
    return { removed: true };
  }

  private bad(message: string) {
    return new BadRequestException({ success: false, error: { code: 'VALIDATION_ERROR', message } });
  }
}
