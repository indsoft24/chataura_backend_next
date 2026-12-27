import { randomUUID } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { cachedAdminSettings } from '../cache/admin-settings-cache';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from './realtime.service';
import { ROOM_BANNER_COOLDOWN_MS, ROOM_BANNER_TTL_MS, RoomBannerKind, bannerAllowed, roomBannerSettings } from './room-banner.rules';

export type RoomBannerInput = {
  kind: RoomBannerKind;
  coins: number;
  /** Who put the bag / sent the gift. */
  userId?: bigint;
  /** Gift name, or the game's name for a win. */
  giftName?: string;
  quantity?: number;
  imageUrl?: string | null;
  level?: number;
  expiresAtMs?: number;
};

/** Shows a banner with a "Go" button to everyone who has the app open. Never throws, never blocks the caller. */
@Injectable()
export class RoomBannerService {
  private readonly logger = new Logger(RoomBannerService.name);
  // shortcut: per-process cooldown map; move to Redis if the API runs on more than one instance.
  private readonly lastAt = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeService,
  ) {}

  async announce(roomId: string, b: RoomBannerInput): Promise<void> {
    try {
      const settings = roomBannerSettings((await cachedAdminSettings(this.prisma))?.extraSettings);
      if (!bannerAllowed(settings, b.kind, b.coins)) return;
      const kind = b.kind === 'big_gift' && b.coins >= settings.royalMinCoins ? 'royal_gift' : b.kind;
      const now = Date.now();
      const key = `${kind}:${roomId}`;
      if (now - (this.lastAt.get(key) ?? 0) < ROOM_BANNER_COOLDOWN_MS) return;
      for (const [k, at] of this.lastAt) if (now - at >= ROOM_BANNER_COOLDOWN_MS) this.lastAt.delete(k);
      this.lastAt.set(key, now);

      const [room, user] = await Promise.all([
        this.prisma.room.findUnique({
          where: { id: roomId },
          select: { title: true, isPrivate: true, isLive: true, endedAt: true, coverImageUrl: true },
        }),
        b.userId
          ? this.prisma.user.findUnique({ where: { id: b.userId }, select: { displayName: true, name: true, avatarUrl: true, country: true } })
          : null,
      ]);
      if (!room || room.isPrivate || !room.isLive || room.endedAt) return;
      await this.realtime.setAppBanner({
        id: randomUUID(),
        kind,
        room_id: roomId,
        room_title: room.title,
        user_name: user?.displayName || user?.name || '',
        user_avatar: user ? (user.avatarUrl ?? '') : (room.coverImageUrl ?? ''),
        user_country: user?.country ?? '',
        coins: b.coins,
        gift_name: b.giftName ?? '',
        quantity: b.quantity ?? 1,
        image_url: b.imageUrl ?? '',
        level: b.level ?? 0,
        expires_at_ms: b.expiresAtMs ?? now + ROOM_BANNER_TTL_MS,
      });
    } catch (e) {
      this.logger.warn(`room banner ${b.kind} (${roomId}) failed: ${String(e)}`);
    }
  }
}
