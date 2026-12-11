import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { LedgerService } from '../wallet/ledger.service';
import { RedisService } from '../../common/redis/redis.service';
import { cachedAdminSettings } from '../../common/cache/admin-settings-cache';
import { hostHoursEarned, istDay, readHostPaySettings } from './host-pay.rules';

type Tx = Prisma.TransactionClient;

const HEARTBEAT_CAP_SECONDS = 30;

const CLOSE_REASONS = new Set([
  'leave',
  'kick',
  'stale_heartbeat',
  'room_ended',
  'admin_suspended',
]);

export type PartyBonus = {
  tier_id: number;
  duration_minutes: number;
  coins: number;
  gems: number;
};

@Injectable()
export class PresenceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly redis: RedisService,
  ) {}

  async open(tx: Tx, userId: bigint, roomId: string) {
    const existing = await tx.userRoomPresenceSession.findFirst({
      where: { userId, roomId, isActive: true },
    });
    if (existing) return existing;
    return tx.userRoomPresenceSession.create({
      data: {
        userId,
        roomId,
        lastHeartbeatAt: new Date(),
        accumulatedSeconds: 0,
        isActive: true,
      },
    });
  }

  async heartbeat(userId: bigint, roomId: string, isHost: boolean) {
    return this.prisma.$transaction(async (tx) => {
      const { session, added } = await this.touch(tx, userId, roomId);
      const bonus_earned = isHost ? await this.payHost(tx, userId, roomId, added) : [];
      return {
        bonus_earned,
        accumulated_seconds: session.accumulatedSeconds,
      };
    });
  }

  async close(
    tx: Tx,
    userId: bigint,
    roomId: string,
    reason: string,
  ): Promise<PartyBonus[]> {
    const session = await tx.userRoomPresenceSession.findFirst({
      where: { userId, roomId, isActive: true },
    });
    if (!session) return [];
    const now = new Date();
    const added = this.delta(session.lastHeartbeatAt, now);
    const accumulated = session.accumulatedSeconds + added;
    await tx.userRoomPresenceSession.update({
      where: { id: session.id },
      data: {
        accumulatedSeconds: accumulated,
        lastHeartbeatAt: now,
        isActive: false,
        closedAt: now,
        closeReason: this.reason(reason),
        finalSeconds: accumulated,
      },
    });
    return [];
  }

  async closeAll(tx: Tx, roomId: string, reason: string) {
    const sessions = await tx.userRoomPresenceSession.findMany({
      where: { roomId, isActive: true },
    });
    for (const session of sessions) {
      await this.close(tx, session.userId, roomId, reason);
    }
  }

  async closeActive(userId: bigint, roomId: string, reason: string) {
    return this.prisma.$transaction((tx) =>
      this.close(tx, userId, roomId, reason),
    );
  }

  private async touch(tx: Tx, userId: bigint, roomId: string) {
    const now = new Date();
    const existing = await tx.userRoomPresenceSession.findFirst({
      where: { userId, roomId, isActive: true },
    });
    if (!existing) {
      const session = await tx.userRoomPresenceSession.create({
        data: {
          userId,
          roomId,
          lastHeartbeatAt: now,
          accumulatedSeconds: 0,
          isActive: true,
        },
      });
      return { session, added: 0 };
    }
    const added = this.delta(existing.lastHeartbeatAt, now);
    const session = await tx.userRoomPresenceSession.update({
      where: { id: existing.id },
      data: { accumulatedSeconds: existing.accumulatedSeconds + added, lastHeartbeatAt: now },
    });
    return { session, added };
  }

  /**
   * Host hourly pay: adds this heartbeat's seconds to the host's IST-day counter and pays every full hour
   * not paid yet (once per user per day per hour number, so a retry never pays twice).
   */
  private async payHost(tx: Tx, userId: bigint, roomId: string, addedSeconds: number): Promise<PartyBonus[]> {
    if (addedSeconds <= 0) return [];
    const cached = await cachedAdminSettings(this.prisma);
    if (!readHostPaySettings(cached?.extraSettings as Record<string, unknown>).enabled) return [];
    const day = istDay();
    const key = `host_pay_s:${userId}:${day}`;
    // shortcut: the day's seconds live in Redis; a Redis wipe loses at most the unpaid part of the current hour.
    const redis = this.redis.getClient();
    const total = await redis.incrby(key, addedSeconds);
    if (total === addedSeconds) await redis.expire(key, 2 * 86400);
    // Money: read the settings row itself, not the cache.
    const row = await tx.adminSetting.findUnique({ where: { id: 1 } });
    const s = readHostPaySettings(row?.extraSettings as Record<string, unknown>);
    if (!s.enabled) return [];
    const hours = hostHoursEarned(total, s.maxHours);
    if (hours <= hostHoursEarned(total - addedSeconds, s.maxHours)) return [];
    const earned: PartyBonus[] = [];
    for (let n = 1; n <= hours; n++) {
      const referenceKey = `host_hour_${day}_${n}`;
      const coins = s.reward === 'coins' ? s.amount : 0;
      const gems = s.reward === 'gems' ? s.amount : 0;
      try {
        await tx.bonusClaim.create({
          data: {
            userId,
            kind: 'host_hour',
            coins,
            referenceKey,
            meta: { source: 'host_hourly', room_id: roomId, hour: n, day, gems },
          },
        });
      } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') continue;
        throw e;
      }
      if (coins > 0) {
        await this.ledger.creditCoins(tx, userId, coins, 'HOST_HOURLY', `Room host hour ${n}`, referenceKey, null, {
          source: 'host_hourly',
          currency: 'coins',
          room_id: roomId,
          hour: n,
          day,
        });
        // Old apps show "+coins — N min in party room" for each item.
        earned.push({ tier_id: 0, duration_minutes: 60, coins, gems: 0 });
      }
      if (gems > 0) {
        const locked = await this.ledger.lockUser(tx, userId);
        const after = BigInt(locked?.gems ?? 0) + BigInt(gems);
        await tx.user.update({
          where: { id: userId },
          data: { gems: { increment: gems }, totalEarnedCoins: { increment: gems } },
        });
        await this.ledger.writeLedger(tx, {
          userId,
          type: 'HOST_HOURLY_GEMS',
          title: `Room host hour ${n}`,
          coinAmount: 0,
          balanceAfter: after,
          referenceId: `${referenceKey}_gems`,
          meta: {
            source: 'host_hourly',
            currency: 'gems',
            gems_delta: gems,
            gems_after: Number(after),
            room_id: roomId,
            hour: n,
            day,
          },
        });
      }
    }
    return earned;
  }

  private delta(last: Date | null, now: Date) {
    if (!last) return HEARTBEAT_CAP_SECONDS;
    const raw = Math.floor((now.getTime() - last.getTime()) / 1000);
    return Math.max(0, Math.min(HEARTBEAT_CAP_SECONDS, raw));
  }

  private reason(reason: string) {
    return CLOSE_REASONS.has(reason) ? reason : 'leave';
  }
}
