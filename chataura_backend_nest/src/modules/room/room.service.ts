import { TtlMemo } from '../../common/cache/ttl-memo';
import { assertSvipLevel, SVIP_PRIVILEGE_LEVEL, assertKickable, assertThemeUsable } from '../svip/svip-gates';
import { SvipChromeRow, svipClientFields, svipFullLevelOf, svipLevelOf } from '../svip/svip-chrome';
import { bandForXp, ensureLaravelLevelBands } from '../gamification/level-bands';
import { readMemberTimeoutSeconds } from './room-state/room-runtime.config';
import { RedisService } from '../../common/redis/redis.service';
import { MusicalChairService } from '../musical-chair/musical-chair.service';
import { RoomStateService } from './room-state/room-state.service';
import { LiveRoomState, LiveSeat } from './room-state/room-state.rules';
import { RoomRewardService } from './room-reward/room-reward.service';
import { OnlinePresenceService } from '../../common/presence/online-presence.service';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Prisma, RoomMemberRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import {
  catalogClientFields,
  presentFrameMedia,
  selectedFrameClientFields,
  type FrameAsset,
} from '../../common/utils/catalog-media';
import { normalizeCountryCode } from '../../common/countries/country-catalog';
import { roomCoverFromInput } from './room-cover';
import { PrismaService } from '../../common/prisma/prisma.service';
import { LedgerService } from '../wallet/ledger.service';
import { buildRoleBadge } from '../user/user.serializer';
import { AgoraService } from './agora.service';
import {
  resolveAgencyRoomMeta,
  type AgencyRoomMeta,
} from './agency-room-meta';
import { PresenceService } from './presence.service';
import { RoomEvents } from './room.events';
import {
  RocketLaunchService,
  type RocketListSummary,
} from './rocket-launch.service';
import { pickCpSeat } from './cp-seat-placement';
import { EntryBarRow, entryBarJoinCommand, wornEntryBarFields } from '../gamification/entry-bar.rules';
import { RealtimeService } from '../../common/fcm/realtime.service';
import { canBlockTarget, resolveActingHost } from './room-authority';
import { cachedAdminSettings } from '../../common/cache/admin-settings-cache';

const KICK_SECONDS = 600;
/** Max party-room staff admins (host + up to 5 admins + 1 co-host). */
const STAFF_ADMIN_LIMIT = 5;
const SEAT_MODE_DIRECT = 'direct';
const SEAT_MODE_REQUEST = 'request';
/** Relationship types whose partners are seated side by side, highest priority first. */
const CP_SEAT_TYPE_CODES = ['cp', 'bcp'] as const;

const personWithFrame = {
  include: { selectedFrame: true, selectedRoleFrame: true, svip: true, selectedEntryBar: true },
} as const;

type UserLite = {
  id: bigint;
  displayId?: string | null;
  name: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  level: number;
  role?: string;
  country?: string | null;
  staffBadgeType?: string | null;
  selectedFrameId: bigint | null;
  selectedRoleFrameId?: bigint | null;
  selectedFrame?: FrameAsset | null;
  selectedRoleFrame?: FrameAsset | null;
  svip?: SvipChromeRow;
  selectedEntryBar?: EntryBarRow | null;
  selectedEntryBarPaidUntil?: Date | null;
};

function coverUrlFromBody(body: {
  cover_image_url?: unknown;
  image?: unknown;
  image_url?: unknown;
  cover?: unknown;
  thumbnail?: unknown;
  room_image?: unknown;
}): string | undefined {
  const raw =
    body.cover_image_url ??
    body.image_url ??
    body.image ??
    body.cover ??
    body.thumbnail ??
    body.room_image;
  return typeof raw === 'string' ? raw : undefined;
}

@Injectable()
export class RoomService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RoomService.name);
  private cleanupTimer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly agora: AgoraService,
    private readonly events: RoomEvents,
    private readonly presence: PresenceService,
    private readonly rockets: RocketLaunchService,
    private readonly online: OnlinePresenceService,
    private readonly rewards: RoomRewardService,
    private readonly roomState: RoomStateService,
    private readonly redis: RedisService,
    private readonly musicalChair: MusicalChairService,
    private readonly realtime: RealtimeService,
  ) {
    this.roomState.setBuilder((roomId) => this.buildLiveState(roomId));
  }

  /**
   * Room state changed (seats, roles, members, settings): the live state document is rebuilt
   * from the database and published once, shortly after (bursts coalesce). The version lives
   * in Postgres (RoomStateService) — nothing about room state is kept in this process.
   */
  private stateChanged(roomId: string) {
    this.usersMemo.delete(roomId);
    this.roomState.changed(roomId);
  }

  private memberTimeoutCache: { at: number; ms: number } | null = null;

  /** Admin-configured "left the room" timeout (no heartbeat), cached for 30 s. */
  private async memberTimeoutMs(): Promise<number> {
    const now = Date.now();
    if (this.memberTimeoutCache && now - this.memberTimeoutCache.at < 30_000) {
      return this.memberTimeoutCache.ms;
    }
    const setting = await this.prisma.adminSetting
      .findUnique({ where: { id: 1 }, select: { extraSettings: true } })
      .catch(() => null);
    const ms = readMemberTimeoutSeconds(setting?.extraSettings as Record<string, unknown>) * 1000;
    this.memberTimeoutCache = { at: now, ms };
    return ms;
  }

  /** Join session id per member, in Redis so every API container agrees (stale-leave guard). */
  private sessionKey(userId: bigint, roomId: string) {
    return `room_session:${roomId}:${userId}`;
  }

  onModuleInit() {
    this.cleanupTimer = setInterval(() => {
      void this.cleanupStaleMembers().catch((e) =>
        this.logger.warn(`stale cleanup: ${String(e)}`),
      );
    }, 30_000);
  }

  onModuleDestroy() {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
  }

  private readonly listCache = new Map<string, { at: number; value: unknown }>();

  /** Same list for every viewer (no following/friends), so share one result for 3 s. */
  async list(query: {
    page?: number;
    limit?: number;
    sort?: string;
    country?: string;
    owner_id?: string;
    following?: string;
    friends?: string;
    viewerId?: bigint;
  }) {
    if (query.following === '1' || query.friends === '1') return this.listUncached(query);
    const key = JSON.stringify([query.page, query.limit, query.sort, query.country, query.owner_id]);
    const hit = this.listCache.get(key);
    if (hit && Date.now() - hit.at < 3000) return hit.value as Awaited<ReturnType<RoomService['listUncached']>>;
    const value = await this.listUncached(query);
    if (this.listCache.size > 200) this.listCache.clear();
    this.listCache.set(key, { at: Date.now(), value });
    return value;
  }

  private async listUncached(query: {
    page?: number;
    limit?: number;
    sort?: string;
    country?: string;
    owner_id?: string;
    following?: string;
    friends?: string;
    viewerId?: bigint;
  }) {
    const take = Math.min(Math.max(Number(query.limit ?? 20), 1), 100);
    const page = Math.max(Number(query.page ?? 1), 1);
    const freshCutoff = new Date(Date.now() - (await this.memberTimeoutMs()));
    // Non-permanent rooms need a fresh host heartbeat or at least one fresh
    // active member. Permanent rooms stay listed while isLive.
    // Private rooms are listed for everyone (clients show a lock; join requires the
    // password). They stay excluded from global room rankings (rankings.service).
    const where: Prisma.RoomWhereInput = {
      isLive: true,
      OR: [
        { isPermanent: true },
        { hostLastHeartbeatAt: { gte: freshCutoff } },
        {
          members: {
            some: {
              isActive: true,
              lastHeartbeatAt: { gte: freshCutoff },
            },
          },
        },
      ],
    };
    if (query.country) {
      where.AND = [
        {
          OR: [
            { countryCode: query.country },
            { allowedCountry: query.country },
            { allowedCountry: null },
          ],
        },
      ];
    }
    if (query.owner_id) where.ownerId = BigInt(query.owner_id);
    if (query.following === '1' && query.viewerId) {
      const following = await this.prisma.userFollower.findMany({
        where: { followerId: query.viewerId, status: 'accepted' },
        select: { followingId: true },
      });
      where.ownerId = { in: following.map((f) => f.followingId) };
    }
    if (query.friends === '1' && query.viewerId) {
      const friends = await this.prisma.friendship.findMany({
        where: { userId: query.viewerId },
        select: { friendId: true },
      });
      where.ownerId = { in: friends.map((f) => f.friendId) };
    }
    const orderBy: Prisma.RoomOrderByWithRelationInput =
      query.sort === 'popular'
        ? { members: { _count: 'desc' } }
        : { lastActivityAt: 'desc' };
    const [rooms, total] = await Promise.all([
      this.prisma.room.findMany({
        where,
        include: {
          owner: personWithFrame,
          host: personWithFrame,
          coHost: personWithFrame,
          theme: true,
          _count: { select: { members: { where: { isActive: true } } } },
        },
        orderBy,
        skip: (page - 1) * take,
        take,
      }),
      this.prisma.room.count({ where }),
    ]);
    const lastPage = Math.max(1, Math.ceil(total / take));
    const globalVideo = await this.isGlobalVideoEnabled();
    const rocketByRoom = await this.rockets.summariesForRooms(
      rooms.map((r) => ({
        id: r.id,
        isPermanent: r.isPermanent,
        isPrivate: r.isPrivate,
        settings: r.settings,
      })),
    );
    const serialized = await Promise.all(
      rooms.map(async (r) => {
        const agency = await this.enrichRoomAgencyFields(r.id, r.ownerId);
        return this.serializeRoom(
          r,
          globalVideo,
          agency,
          rocketByRoom.get(r.id),
        );
      }),
    );
    return {
      success: true,
      data: serialized,
      meta: {
        total,
        page,
        current_page: page,
        last_page: lastPage,
        limit: take,
      },
      current_page: page,
      last_page: lastPage,
      per_page: take,
      total,
      has_more: page < lastPage,
    };
  }

  async mine(userId: bigint, page = 1, limit = 50) {
    const take = Math.min(Math.max(limit, 1), 100);
    const safePage = Math.max(page, 1);
    const where: Prisma.RoomWhereInput = {
      ownerId: userId,
      OR: [{ isLive: true }, { isPermanent: true }],
    };
    const [rooms, total] = await Promise.all([
      this.prisma.room.findMany({
        where,
        include: {
          owner: personWithFrame,
          host: personWithFrame,
          coHost: personWithFrame,
          theme: true,
          _count: { select: { members: { where: { isActive: true } } } },
        },
        skip: (safePage - 1) * take,
        take,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.room.count({ where }),
    ]);
    const lastPage = Math.max(1, Math.ceil(total / take));
    const globalVideo = await this.isGlobalVideoEnabled();
    const rocketByRoom = await this.rockets.summariesForRooms(
      rooms.map((r) => ({
        id: r.id,
        isPermanent: r.isPermanent,
        isPrivate: r.isPrivate,
        settings: r.settings,
      })),
    );
    const serialized = await Promise.all(
      rooms.map(async (r) => {
        const agency = await this.enrichRoomAgencyFields(r.id, r.ownerId);
        return this.serializeRoom(
          r,
          globalVideo,
          agency,
          rocketByRoom.get(r.id),
        );
      }),
    );
    return {
      success: true,
      data: serialized,
      meta: {
        total,
        page: safePage,
        current_page: safePage,
        last_page: lastPage,
        limit: take,
      },
      current_page: safePage,
      last_page: lastPage,
      per_page: take,
      total,
      has_more: safePage < lastPage,
    };
  }

  async themes() {
    const rows = await this.prisma.roomTheme.findMany({
      where: { isActive: true, ownerUserId: null },
      orderBy: { id: 'asc' },
    });
    return rows.map((t) => ({
      id: Number(t.id),
      name: t.name,
      image_url: t.imageUrl,
      coin_cost: t.coinCost,
    }));
  }

  async show(id: string) {
    const room = await this.findRoom(id, true);
    const globalVideo = await this.isGlobalVideoEnabled();
    const agency = await this.enrichRoomAgencyFields(room.id, room.ownerId);
    return this.serializeRoom(room, globalVideo, agency);
  }

  async create(
    userId: bigint,
    body: {
      title: string;
      max_seats?: number;
      settings?: {
        allow_video?: boolean;
        allow_gifts?: boolean;
        allow_games?: boolean;
      };
      cover_image_url?: string;
      image?: string;
      image_url?: string;
      cover?: string;
      thumbnail?: string;
      room_image?: string;
      description?: string;
      tags?: string[];
      allowed_gender?: string;
      country_code?: string;
      allowed_country?: string;
      min_age?: number;
      max_age?: number;
      theme_id?: number;
      /** public | private — default public */
      visibility?: string;
      is_private?: boolean | string;
      password?: string;
      /** direct | request — default request */
      seat_mode?: string;
    },
  ) {
    const maxSeats = Math.min(Math.max(Number(body.max_seats ?? 8), 1), 20);
    const isPrivate =
      body.is_private === true ||
      body.is_private === 'true' ||
      String(body.visibility ?? '').toLowerCase() === 'private';
    const seatMode =
      String(body.seat_mode ?? SEAT_MODE_REQUEST).toLowerCase() ===
      SEAT_MODE_DIRECT
        ? SEAT_MODE_DIRECT
        : SEAT_MODE_REQUEST;

    if (isPrivate) {
      const pw = String(body.password ?? '').trim();
      if (pw.length < 4) {
        throw new BadRequestException({
          success: false,
          error: {
            code: 'PASSWORD_REQUIRED',
            message: 'Private rooms require a password (min 4 characters)',
          },
        });
      }
    } else {
      // One public permanent room per owner.
      // 1) Free soft-closed slots that still have isPermanent=true.
      await this.prisma.room.updateMany({
        where: {
          ownerId: userId,
          isPermanent: true,
          isPrivate: false,
          isLive: false,
        },
        data: { isPermanent: false },
      });

      // 2) Hostless live permanent rooms: restore owner as host — never auto-end.
      // Empty permanent / agency-linked rooms stay listed and joinable until Delete.
      await this.prisma.room.updateMany({
        where: {
          ownerId: userId,
          isPermanent: true,
          isPrivate: false,
          isLive: true,
          hostId: null,
        },
        data: { hostId: userId },
      });

      // 3) Block only if a real live public permanent room remains.
      const existingPublic = await this.prisma.room.findFirst({
        where: {
          ownerId: userId,
          isPermanent: true,
          isPrivate: false,
          isLive: true,
        },
        select: { id: true, title: true, displayId: true },
      });
      if (existingPublic) {
        throw new ForbiddenException({
          success: false,
          error: {
            code: 'PUBLIC_ROOM_LIMIT',
            message: `You already own Public Room "${existingPublic.title}" (#${existingPublic.displayId}). Open it → Exit → Delete Room, then create again — or choose Private.`,
          },
        });
      }
    }

    const passwordHash = isPrivate
      ? await bcrypt.hash(String(body.password).trim(), 10)
      : null;
    if (body.theme_id) await assertThemeUsable(this.prisma, userId, BigInt(body.theme_id));
    const displayId = await this.uniqueDisplayId();
    const globalVideo = await this.isGlobalVideoEnabled();
    const isAudioOnly = body.settings?.allow_video === false;
    const room = await this.prisma.room.create({
      data: {
        title: body.title,
        displayId,
        ownerId: userId,
        hostId: userId,
        agoraChannelName: `room_${displayId}`,
        maxSeats,
        isPermanent: !isPrivate,
        isPrivate,
        passwordHash,
        seatMode,
        settings: {
          allow_video: globalVideo && !isAudioOnly,
          audio_only: isAudioOnly,
          // Gifts always on for public + private rooms (no agency gate).
          allow_gifts: true,
          allow_games: body.settings?.allow_games ?? true,
          private: isPrivate,
          seat_mode: seatMode,
        },
        coverImageUrl: roomCoverFromInput(coverUrlFromBody(body)) || null,
        description: body.description ?? null,
        tags: body.tags ?? [],
        allowedGender: body.allowed_gender ?? null,
        countryCode: normalizeCountryCode(body.country_code) ?? null,
        allowedCountry: (() => {
          const c = normalizeCountryCode(body.allowed_country);
          return !c || c === 'ALL' ? null : c;
        })(),
        minAge: body.min_age ?? null,
        maxAge: body.max_age ?? null,
        themeId: body.theme_id ? BigInt(body.theme_id) : null,
        lastActivityAt: new Date(),
        hostLastHeartbeatAt: new Date(),
      },
      include: {
        owner: personWithFrame,
        host: personWithFrame,
        coHost: personWithFrame,
        theme: true,
        _count: { select: { members: true } },
      },
    });
    await this.ensureSeats(room.id, maxSeats);
    await this.prisma.roomMember.upsert({
      where: { roomId_userId: { roomId: room.id, userId } },
      create: {
        roomId: room.id,
        userId,
        role: 'host',
        agoraUid: this.agoraUid(userId),
        isActive: true,
        lastHeartbeatAt: new Date(),
      },
      update: {
        role: 'host',
        isActive: true,
        agoraUid: this.agoraUid(userId),
        lastHeartbeatAt: new Date(),
      },
    });
    const fresh = await this.findRoom(room.id, true);
    return this.serializeRoom(fresh, globalVideo);
  }

  async update(userId: bigint, id: string, body: Record<string, unknown>) {
    const room = await this.findRoom(id);
    const isHost = room.hostId === userId;
    const isCoHost = room.coHostId === userId || room.actingHostId === userId;
    if (!isHost && !isCoHost) {
      throw new ForbiddenException({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Only host can update this room' },
      });
    }
    if (isCoHost && !isHost) {
      if (body.theme_id === undefined) {
        throw new ForbiddenException({
          success: false,
          error: {
            code: 'FORBIDDEN',
            message: 'Co-host may only change theme',
          },
        });
      }
      if (body.theme_id) await assertThemeUsable(this.prisma, room.ownerId, BigInt(String(body.theme_id)));
      const updated = await this.prisma.room.update({
        where: { id: room.id },
        data: { themeId: BigInt(String(body.theme_id)) },
        include: {
          owner: personWithFrame,
          host: personWithFrame,
          coHost: personWithFrame,
          theme: true,
          _count: { select: { members: { where: { isActive: true } } } },
        },
      });
      const globalVideo = await this.isGlobalVideoEnabled();
      return this.serializeRoom(updated, globalVideo);
    }
    if (body.theme_id) await assertThemeUsable(this.prisma, room.ownerId, BigInt(String(body.theme_id)));
    const cover = roomCoverFromInput(coverUrlFromBody(body));
    if (cover === false) {
      throw new BadRequestException({
        success: false,
        error: { code: 'INVALID_COVER', message: 'Upload the room picture again' },
      });
    }
    const wantsCountry = body.allowed_country !== undefined;
    const nextCountry = (() => {
      const c = normalizeCountryCode(typeof body.allowed_country === 'string' ? body.allowed_country : null);
      return !c || c === 'ALL' ? null : c;
    })();
    if (wantsCountry && nextCountry && nextCountry !== 'OTHER' && !/^[A-Z]{2}$/.test(nextCountry)) {
      throw new BadRequestException({
        success: false,
        error: { code: 'INVALID_COUNTRY', message: 'Unknown country' },
      });
    }
    const rawMax =
      body.max_seats !== undefined && body.max_seats !== null
        ? body.max_seats
        : body.maxSeats !== undefined && body.maxSeats !== null
          ? body.maxSeats
          : undefined;
    const wantsMaxSeats = rawMax !== undefined;
    const nextMaxSeats = wantsMaxSeats
      ? Math.min(Math.max(Number(rawMax), 1), 20)
      : null;
    if (wantsMaxSeats && !Number.isFinite(nextMaxSeats as number)) {
      throw new BadRequestException({
        success: false,
        error: { code: 'INVALID_MAX_SEATS', message: 'max_seats must be 1–20' },
      });
    }

    // When shrinking capacity: free occupants then drop seat rows beyond the new max.
    if (nextMaxSeats != null && nextMaxSeats < room.maxSeats) {
      await this.trimSeatsAbove(room.id, nextMaxSeats);
    }

    const updated = await this.prisma.room.update({
      where: { id: room.id },
      data: {
        ...(typeof body.title === 'string' ? { title: body.title } : {}),
        ...(cover !== undefined ? { coverImageUrl: cover } : {}),
        ...(wantsCountry ? { allowedCountry: nextCountry } : {}),
        ...(body.seat_mode === SEAT_MODE_DIRECT || body.seat_mode === SEAT_MODE_REQUEST ? { seatMode: body.seat_mode } : {}),
        ...(typeof body.description === 'string'
          ? { description: body.description }
          : {}),
        ...(body.settings ? { settings: body.settings } : {}),
        ...(body.theme_id !== undefined
          ? { themeId: BigInt(String(body.theme_id)) }
          : {}),
        ...(nextMaxSeats != null ? { maxSeats: nextMaxSeats } : {}),
      },
      include: {
        owner: personWithFrame,
        host: personWithFrame,
        coHost: personWithFrame,
        theme: true,
        _count: { select: { members: { where: { isActive: true } } } },
      },
    });

    if (nextMaxSeats != null && nextMaxSeats > room.maxSeats) {
      await this.ensureSeats(room.id, nextMaxSeats);
    }

    if (nextMaxSeats != null && nextMaxSeats !== room.maxSeats) {
      const snap = await this.seatsSnapshot(room.id, userId, nextMaxSeats);
      this.events.emitSeatUpdated(room.id, snap);
      this.stateChanged(room.id);
    }
    this.stateChanged(room.id);

    const globalVideo = await this.isGlobalVideoEnabled();
    return this.serializeRoom(updated, globalVideo);
  }

  async remove(userId: bigint, id: string) {
    const room = await this.findRoom(id);
    if (room.ownerId !== userId && room.hostId !== userId) {
      throw new ForbiddenException({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Only host can close this room' },
      });
    }
    // Public permanent rooms: owner/host may consciously delete (frees the 1-public slot).
    // Soft-end + clear permanent so the room leaves discovery, rankings, and create quota.
    await this.prisma.room.update({
      where: { id: room.id },
      data: {
        isLive: false,
        isPermanent: false,
        endedAt: new Date(),
        hostId: null,
        actingHostId: null,
        passwordHash: null,
      },
    });
    await this.prisma.$transaction(async (tx) => {
      await tx.roomMember.updateMany({
        where: { roomId: room.id },
        data: { isActive: false, hostMutedByUserId: null },
      });
      await this.presence.closeAll(tx, room.id, 'room_ended');
    });
    if (room.isPrivate) {
      // Private rooms are fully removed once closed.
      await this.prisma.room.delete({ where: { id: room.id } }).catch(() => null);
    }
    this.stateChanged(room.id);
    if (room.isPrivate) return { message: 'Private room deleted' };
    return { message: room.isPermanent ? 'Public room deleted' : 'Room closed' };
  }

  /** Admin panel: find rooms by room id (exact or partial), title, or owner account id. */
  async adminSearch(q: string) {
    const term = q.trim();
    const where: Prisma.RoomWhereInput = term
      ? {
          OR: [
            { displayId: { startsWith: term } },
            { title: { contains: term, mode: 'insensitive' } },
            ...(/^\d{1,18}$/.test(term) ? [{ ownerId: BigInt(term) }] : []),
            { owner: { displayId: term } },
          ],
        }
      : { OR: [{ isLive: true }, { isPermanent: true }] };
    const rows = await this.prisma.room.findMany({
      where,
      orderBy: [{ isLive: 'desc' }, { createdAt: 'desc' }],
      take: 30,
      include: {
        owner: { select: { id: true, displayId: true, name: true, displayName: true, avatarUrl: true } },
        _count: { select: { members: { where: { isActive: true } } } },
      },
    });
    return {
      success: true,
      data: {
        rooms: rows.map((r) => ({
          id: r.id,
          room_id: r.displayId,
          title: r.title,
          cover_image_url: r.coverImageUrl,
          is_live: r.isLive && !r.endedAt,
          is_private: r.isPrivate,
          members: r._count.members,
          created_at: r.createdAt,
          ended_at: r.endedAt,
          owner: {
            id: r.owner.id.toString(),
            display_id: r.owner.displayId,
            name: r.owner.displayName || r.owner.name,
            avatar_url: r.owner.avatarUrl,
          },
        })),
      },
    };
  }

  /** Admin panel: end a room for good (leaves the lobby, everyone is removed, no one can rejoin). */
  async adminDelete(id: string) {
    const room = await this.findRoom(id);
    await this.prisma.room.update({
      where: { id: room.id },
      data: { isLive: false, isPermanent: false, endedAt: new Date(), hostId: null, actingHostId: null, passwordHash: null },
    });
    await this.prisma.$transaction(async (tx) => {
      await tx.roomMember.updateMany({ where: { roomId: room.id }, data: { isActive: false, hostMutedByUserId: null } });
      await this.presence.closeAll(tx, room.id, 'room_ended');
    });
    this.stateChanged(room.id);
    return { success: true, message: 'Room deleted' };
  }

  async join(
    userId: bigint,
    id: string,
    body?: { password?: string; rtc_role?: string },
  ) {
    const room = await this.findRoom(id, true);
    if (!room.isLive) {
      throw new ForbiddenException({
        success: false,
        error: { code: 'NOT_ELIGIBLE', message: 'Room is not live' },
      });
    }
    await this.assertNotBlocked(room.id, userId);

    const isOwnerOrHost =
      room.ownerId === userId || room.hostId === userId;

    if (!isOwnerOrHost) {
      if (room.isPrivate) {
        const pw = String(body?.password ?? '').trim();
        if (!pw) {
          throw new ForbiddenException({
            success: false,
            error: {
              code: 'ROOM_PASSWORD_REQUIRED',
              message: 'This private room requires a password',
            },
          });
        }
        if (
          !room.passwordHash ||
          !(await bcrypt.compare(pw, room.passwordHash))
        ) {
          throw new ForbiddenException({
            success: false,
            error: {
              code: 'INVALID_ROOM_PASSWORD',
              message: 'Incorrect room password',
            },
          });
        }
      }
    }

    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      include: { selectedFrame: true, selectedRoleFrame: true, svip: true, selectedEntryBar: true },
    });
    const agoraUid = this.agoraUid(userId);
    let hostReclaimedFrom: bigint | null = null;
    const keepAliveEmpty = await this.isKeepAliveEmptyRoom(
      room.id,
      room.ownerId,
      room.isPermanent,
    );
    const member = await this.prisma.$transaction(async (tx) => {
      let role: RoomMemberRole = 'listener';
      // Owner returning after Leave takes host back from the interim host.
      // Permanent / agency rooms: the owner is always the nominal host on join.
      // Other rooms: an owner still active (re-opening) keeps a deliberate transfer.
      if (room.ownerId === userId && room.hostId !== userId) {
        const existing = await tx.roomMember.findUnique({
          where: { roomId_userId: { roomId: room.id, userId } },
          select: { isActive: true },
        });
        if (keepAliveEmpty || !existing?.isActive) {
          const reclaim = await this.reclaimHostForOwner(tx, room.id, userId);
          if (reclaim.reclaimed) {
            hostReclaimedFrom = reclaim.previousHostId;
            role = 'host';
          }
        }
      }
      // Room host is strictly and permanently the room owner (room.ownerId).
      // Under NO circumstances should any other user ever become 'host'!
      if (room.ownerId === userId) {
        role = 'host';
        if (room.hostId !== userId) {
          await tx.room.update({
            where: { id: room.id },
            data: { hostId: userId, hostLastHeartbeatAt: new Date() },
          });
        }
      } else if (room.coHostId === userId || room.actingHostId === userId) {
        // Co-host keeps the role while the host is away (and may be acting host).
        role = 'co_host';
      } else {
        role = 'listener';
        // Ensure room.hostId permanently stays locked to room.ownerId
        if (room.hostId !== room.ownerId) {
          await tx.room.update({
            where: { id: room.id },
            data: { hostId: room.ownerId },
          });
        }
      }

      // Ensure seatIndex strictly reflects actual seat occupancy in the database
      const actualSeat = await tx.seat.findFirst({
        where: { roomId: room.id, userId },
      });
      const finalSeatIndex =
        role === 'listener' ? null : (actualSeat ? actualSeat.seatIndex : null);
      // Room Reward Levels: continue the visitor's stay after a short drop, else start a new one.
      const stayStartedAt = await this.rewards.stayStartForJoin(tx, room.id, userId, new Date());

      const m = await tx.roomMember.upsert({
        where: { roomId_userId: { roomId: room.id, userId } },
        create: {
          roomId: room.id,
          userId,
          role,
          agoraUid,
          seatIndex: finalSeatIndex,
          isActive: true,
          lastHeartbeatAt: new Date(),
          stayStartedAt,
        },
        update: {
          isActive: true,
          role,
          agoraUid,
          seatIndex: finalSeatIndex,
          lastHeartbeatAt: new Date(),
          stayStartedAt,
        },
      });
      await tx.room.update({
        where: { id: room.id },
        data: { lastActivityAt: new Date() },
      });
      await this.presence.open(tx, userId, room.id);
      return m;
    });
    // One room per account: joining here leaves every other room (seat freed, presence closed).
    await this.leaveOtherRooms(userId, room.id);
    if (hostReclaimedFrom != null) {
      const snap = await this.seatsSnapshot(room.id, userId, room.maxSeats);
      this.events.emitSeatUpdated(room.id, snap);
      this.stateChanged(room.id);
    }
    // Host back → full control returns; co-host / admin arriving → may act for an away host.
    await this.syncRoomAuthority(room.id);
    // New member (count, possibly host reclaim / seat): publish the room state.
    this.stateChanged(room.id);
    void this.announceEntryBar(room.id, user, agoraUid);

    const publisher = ['host', 'co_host', 'speaker'].includes(member.role);
    const token = this.agora.buildToken(
      room.agoraChannelName,
      agoraUid,
      publisher,
    );
    const fresh = await this.findRoom(room.id, true);
    const globalVideo = await this.isGlobalVideoEnabled();
    const agency = await this.enrichRoomAgencyFields(fresh.id, fresh.ownerId);
    const roleFields = this.roleBadgeFields(user);
    const seatsSnap = await this.seatsSnapshot(room.id, userId, room.maxSeats);
    const sessionId = `${userId}_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    await this.redis
      .getClient()
      .set(this.sessionKey(userId, room.id), sessionId, 'EX', 7 * 24 * 3600)
      .catch(() => null);
    return {
      room: await this.serializeRoom(fresh, globalVideo, agency),
      member: this.serializeMember(member, user),
      host_reclaimed_from:
        hostReclaimedFrom != null ? Number(hostReclaimedFrom) : null,
      ...token,
      media_defaults: { mic_on: false, camera_on: false },
      room_reward: await this.rewards.summary(fresh.id),
      session_id: sessionId,
      seats_version: seatsSnap.seats_version,
      seats: seatsSnap.seats,
      join_event: {
        type: 'join',
        uid: agoraUid,
        user_id: Number(userId),
        display_id: user.displayId ?? null,
        displayName: user.displayName ?? user.name,
        display_name: user.displayName ?? user.name,
        avatar: user.avatarUrl,
        avatarUrl: user.avatarUrl,
        avatar_url: user.avatarUrl,
        selected_frame_id: user.selectedFrameId
          ? Number(user.selectedFrameId)
          : null,
        ...selectedFrameClientFields(user.selectedFrame),
        ...roleFields,
        suppressed: false,
      },
    };
  }

  private async leaveOtherRooms(userId: bigint, roomId: string) {
    const others = await this.prisma.roomMember.findMany({
      where: { userId, isActive: true, roomId: { not: roomId } },
      select: { roomId: true },
    });
    for (const o of others) {
      await this.leave(userId, o.roomId).catch((e) =>
        this.logger.warn(`leaveOtherRooms user=${userId} room=${o.roomId}: ${String(e)}`),
      );
    }
  }

  private async activeElsewhere(userId: bigint, roomId: string) {
    const n = await this.prisma.roomMember.count({
      where: { userId, isActive: true, roomId: { not: roomId }, room: { isLive: true } },
    });
    return n > 0;
  }

  async leave(userId: bigint, id: string, sessionId?: string) {
    const room = await this.findRoom(id);
    const sessionKey = this.sessionKey(userId, room.id);
    const redisClient = this.redis.getClient();
    const activeSession = await redisClient.get(sessionKey).catch(() => null);
    if (sessionId && activeSession && sessionId !== activeSession) {
      this.logger.warn(
        `stale leave ignored: user=${userId} room=${id} incomingSession=${sessionId} activeSession=${activeSession}`,
      );
      return {
        room_ended: false,
        room_deleted: false,
        bonus_earned: [],
        stale_ignored: true,
      };
    }
    if (activeSession && (!sessionId || sessionId === activeSession)) {
      await redisClient.del(sessionKey).catch(() => 0);
    }
    await this.musicalChair.endIfStarter(room.id, userId).catch(() => undefined);
    let roomEnded = false;
    let roomDeleted = false;
    let bonusEarned: Array<{
      tier_id: number;
      duration_minutes: number;
      coins: number;
      gems: number;
    }> = [];
    await this.prisma.$transaction(async (tx) => {
      await tx.roomMember.updateMany({
        where: { roomId: room.id, userId },
        data: { isActive: false, seatIndex: null, role: 'listener' },
      });
      await tx.seat.updateMany({
        where: { roomId: room.id, userId },
        data: { userId: null, isMuted: false, mutedByUserId: null },
      });
      if (room.hostId === userId) {
        const lockedRoom = await tx.$queryRaw<
          Array<{ id: string; host_id: bigint | null; is_permanent: boolean }>
        >`SELECT id, host_id, is_permanent FROM rooms WHERE id = ${room.id}::uuid FOR UPDATE`;
        if (lockedRoom[0]?.host_id === userId) {
          const keepAlive = await this.isKeepAliveEmptyRoom(
            room.id,
            room.ownerId,
            lockedRoom[0].is_permanent || room.isPermanent,
            tx,
          );
          // The owner stays host; their powers pass to an acting host (syncRoomAuthority below).
          await tx.room.update({
            where: { id: room.id },
            data: { hostId: room.ownerId },
          });
          if (!keepAlive) {
            const otherActiveCount = await tx.roomMember.count({
              where: { roomId: room.id, isActive: true, userId: { not: userId } },
            });
            if (otherActiveCount === 0) {
              await tx.room.update({
                where: { id: room.id },
                data: { isLive: false, endedAt: new Date(), hostId: room.ownerId },
              });
              roomEnded = true;
            }
          }
        }
      }
      bonusEarned = await this.presence.close(tx, userId, room.id, 'leave');
      if (roomEnded) {
        // A new party session starts without mutes from the previous one.
        await tx.roomMember.updateMany({
          where: { roomId: room.id, hostMutedByUserId: { not: null } },
          data: { hostMutedByUserId: null },
        });
        await this.presence.closeAll(tx, room.id, 'room_ended');
      }
    });

    // Private rooms: hard-delete when host left and nobody remains.
    if (room.isPrivate) {
      const activeLeft = await this.prisma.roomMember.count({
        where: { roomId: room.id, isActive: true },
      });
      if (activeLeft === 0 || roomEnded) {
        await this.prisma.room
          .delete({ where: { id: room.id } })
          .catch(() => null);
        roomDeleted = true;
        roomEnded = true;
      }
    }

    // Host or acting host left → the next person in line acts for the host.
    if (!roomDeleted) await this.syncRoomAuthority(room.id);
    this.stateChanged(room.id);
    return {
      message: roomDeleted ? 'Private room deleted' : 'Left room',
      bonus_earned: bonusEarned,
      room_ended: roomEnded,
      room_deleted: roomDeleted,
      is_permanent: room.isPermanent,
    };
  }

  async heartbeat(userId: bigint, id: string) {
    const room = await this.findRoom(id);
    // Liveness + continuous-stay tracking (Room Reward Levels) in one statement.
    const memberActive = await this.rewards.heartbeatMember(room.id, userId);
    if (!memberActive && (await this.activeElsewhere(userId, room.id))) {
      // A leftover screen of a room the user already left for another one: don't ask it to
      // rejoin (that would pull the user out of the new room) and don't keep its stay alive.
      return { ok: true, bonus_earned: [], accumulated_seconds: 0, member_active: true, moved_to_other_room: true };
    }
    await this.prisma.seat.updateMany({
      where: { roomId: room.id, userId },
      data: { lastHeartbeatAt: new Date() },
    });
    if (room.hostId === userId) {
      await this.prisma.room.update({
        where: { id: room.id },
        data: { hostLastHeartbeatAt: new Date(), lastActivityAt: new Date() },
      });
    }
    // Host hourly pay only while the server still counts the host as in the room.
    const presence = await this.presence.heartbeat(userId, room.id, room.hostId === userId && memberActive !== false);
    void this.online.touch(userId);
    const agency = await this.enrichRoomAgencyFields(room.id, room.ownerId);
    return {
      ok: true,
      bonus_earned: presence.bonus_earned,
      accumulated_seconds: presence.accumulated_seconds,
      agency_linked: agency.agency_linked,
      agency_cashback: agency.agency_cashback,
      room_reward: await this.rewards.summary(room.id),
      /** False: the server timed this member out — the app rejoins (POST /rooms/:id/join). */
      member_active: memberActive,
    };
  }

  /**
   * Agora token for the caller's OWN uid. A client-supplied `uid` is ignored: signing tokens for
   * arbitrary uids let one user join the channel as another (wrong name / seat / gifts).
   */
  async token(userId: bigint, id: string, _uid?: string) {
    const room = await this.findRoom(id);
    const member = await this.prisma.roomMember.findUnique({
      where: { roomId_userId: { roomId: room.id, userId } },
    });
    const agoraUid = this.agoraUid(userId);
    const publisher = ['host', 'co_host', 'speaker'].includes(
      member?.role ?? 'listener',
    );
    return this.agora.buildToken(room.agoraChannelName, agoraUid, publisher);
  }

  /** Member list per room: every phone asks for it when someone joins, so one load is shared. */
  private readonly usersMemo = new TtlMemo(500);

  /**
   * Room members, `limit` per page (0 = all). The full list is loaded once per room per 2 s
   * (and fresh after any join / leave / seat change) and pages are cut from it.
   */
  async users(id: string, page = 1, limit = 0) {
    const room = await this.findRoom(id);
    const { users } = await this.usersMemo.get(room.id, 2_000, () => this.usersUncached(room.id));
    if (limit <= 0) return { users, has_more: false };
    const size = Math.min(limit, 100);
    const from = (Math.max(page, 1) - 1) * size;
    return { users: users.slice(from, from + size), has_more: from + size < users.length };
  }

  private async usersUncached(roomId: string) {
    const room = { id: roomId };
    // "In the room" has one definition: is_active (maintained by the cleanup job).
    const members = await this.prisma.roomMember.findMany({
      where: {
        roomId: room.id,
        isActive: true,
      },
      include: {
        user: { include: { selectedFrame: true, selectedRoleFrame: true, svip: true, selectedEntryBar: true } },
      },
    });
    // Deduplicate by account userId (unique constraint exists, but be defensive).
    const seen = new Set<string>();
    const unique = members.filter((m) => {
      const key = m.userId.toString();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    // SVIP privilege: SVIP members are listed first, higher level first (stable otherwise).
    unique.sort((a, b) => svipFullLevelOf(b.user.svip) - svipFullLevelOf(a.user.svip));
    // Same XP → level rule as the profile screen, so the list shows each user's real level.
    const bands = await ensureLaravelLevelBands(this.prisma);
    return {
      users: unique.map((m) => ({
        ...this.serializeMember(m, m.user),
        level: bandForXp(Number(m.user.xp), bands).level,
      })),
    };
  }

  async isBlocked(userId: bigint, id: string) {
    const room = await this.findRoom(id);
    const blocked = await this.activeBlock(room.id, userId);
    return { is_blocked: !!blocked, room_id: room.id };
  }

  /**
   * Host view of the co-host and staff admins, in the room or not, so a host can free a slot
   * held by someone who has left.
   */
  async staffList(actorId: bigint, id: string) {
    const room = await this.findRoom(id);
    this.assertHostAuthority(room, actorId);
    const userSelect = {
      id: true,
      name: true,
      displayName: true,
      avatarUrl: true,
      displayId: true,
      level: true,
    } as const;
    const [coHost, rows] = await Promise.all([
      room.coHostId
        ? this.prisma.user.findUnique({ where: { id: room.coHostId }, select: userSelect })
        : Promise.resolve(null),
      this.prisma.roomStaffAdmin.findMany({
        where: { roomId: room.id },
        orderBy: { id: 'asc' },
        include: { user: { select: userSelect } },
      }),
    ]);
    const ids = [...rows.map((r) => r.userId), ...(coHost ? [coHost.id] : [])];
    const active = await this.prisma.roomMember.findMany({
      where: { roomId: room.id, userId: { in: ids }, isActive: true },
      select: { userId: true },
    });
    const present = new Set(active.map((m) => m.userId.toString()));
    type StaffUser = NonNullable<typeof coHost>;
    const view = (u: StaffUser, role: string, since?: Date) => ({
      user_id: Number(u.id),
      display_id: u.displayId,
      name: u.displayName ?? u.name,
      avatar: u.avatarUrl,
      level: u.level,
      role,
      in_room: present.has(u.id.toString()),
      since: since?.toISOString() ?? null,
    });
    return {
      co_host: coHost ? view(coHost, 'co_host') : null,
      admins: rows.map((r) => view(r.user, 'admin', r.createdAt)),
      admin_limit: STAFF_ADMIN_LIMIT,
    };
  }

  async blockedUsers(actorId: bigint, id: string) {
    const room = await this.findRoom(id);
    this.assertHostAuthority(room, actorId);
    const rows = await this.prisma.roomBlock.findMany({
      where: {
        roomId: room.id,
        kind: 'block',
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
      include: { user: true },
      orderBy: { id: 'desc' },
    });
    return rows.map((r) => ({
      user_id: Number(r.userId),
      name: r.user.displayName ?? r.user.name,
      avatar: r.user.avatarUrl,
      blocked_at: r.createdAt.toISOString(),
    }));
  }

  async block(
    actorId: bigint,
    id: string,
    targetId: bigint,
    reason?: string,
    kind = 'block',
  ) {
    const room = await this.findRoom(id);
    if (targetId === room.ownerId) {
      throw new ForbiddenException({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Cannot block the owner' },
      });
    }
    // Host and acting host: anyone but the owner. Co-host and room admins: ordinary members only.
    const allowed = canBlockTarget({
      actorId,
      targetId,
      ownerId: room.ownerId,
      hostId: room.hostId,
      actingHostId: room.actingHostId,
      coHostId: room.coHostId,
      adminIds: (await this.staffAdminIds(room.id)).map((n) => BigInt(n)),
    });
    if (!allowed) {
      throw new ForbiddenException({
        success: false,
        error: { code: 'FORBIDDEN', message: 'You cannot kick or ban this member' },
      });
    }
    if (kind === 'kick') await assertKickable(this.prisma, targetId);
    await this.prisma.roomBlock.create({
      data: {
        roomId: room.id,
        userId: targetId,
        reason: reason ?? null,
        kind,
        expiresAt:
          kind === 'kick' ? new Date(Date.now() + KICK_SECONDS * 1000) : null,
      },
    });
    await this.prisma.roomMember.updateMany({
      where: { roomId: room.id, userId: targetId },
      data: { isActive: false, seatIndex: null, role: 'listener' },
    });
    this.stateChanged(room.id);
    await this.prisma.seat.updateMany({
      where: { roomId: room.id, userId: targetId },
      data: { userId: null, isMuted: false, mutedByUserId: null },
    });
    await this.presence.closeActive(
      targetId,
      room.id,
      kind === 'kick' ? 'kick' : 'leave',
    );
    await this.syncRoomAuthority(room.id);
    return { message: kind === 'kick' ? 'User kicked' : 'User blocked' };
  }

  async kick(actorId: bigint, id: string, targetId: bigint, reason?: string) {
    return this.block(actorId, id, targetId, reason, 'kick');
  }

  async unblock(actorId: bigint, id: string, targetId: bigint) {
    const room = await this.findRoom(id);
    this.assertHostAuthority(room, actorId);
    await this.prisma.roomBlock.deleteMany({
      where: { roomId: room.id, userId: targetId },
    });
    return { message: 'User unblocked' };
  }

  async setCoHost(actorId: bigint, id: string, targetId: bigint) {
    const room = await this.findRoom(id);
    this.assertHost(room, actorId);
    if (targetId === room.hostId || targetId === room.ownerId) {
      throw new BadRequestException({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Host and room owner cannot be co-host',
        },
      });
    }
    await this.requireActiveMember(room.id, targetId);

    // Single co-host slot: demote previous co-host member role if any.
    if (room.coHostId && room.coHostId !== targetId) {
      await this.prisma.roomMember.updateMany({
        where: { roomId: room.id, userId: room.coHostId, role: 'co_host' },
        data: { role: 'speaker' },
      });
    }

    // Co-host is not a staff admin — clear staff-admin seat if present.
    await this.prisma.roomStaffAdmin.deleteMany({
      where: { roomId: room.id, userId: targetId },
    });

    await this.prisma.room.update({
      where: { id: room.id },
      data: { coHostId: targetId },
    });
    await this.prisma.roomMember.updateMany({
      where: { roomId: room.id, userId: targetId },
      data: { role: 'co_host' },
    });
    await this.syncRoomAuthority(room.id);
    this.stateChanged(room.id);
    return {
      message: 'Co-host assigned',
      co_host_id: Number(targetId),
      admin_ids: await this.staffAdminIds(room.id),
    };
  }

  async clearCoHost(actorId: bigint, id: string) {
    const room = await this.findRoom(id);
    this.assertHost(room, actorId);
    if (!room.coHostId) {
      return { message: 'No co-host', co_host_id: null, admin_ids: await this.staffAdminIds(room.id) };
    }
    const previous = room.coHostId;
    await this.prisma.roomMember.updateMany({
      where: { roomId: room.id, userId: previous, role: 'co_host' },
      data: { role: 'speaker' },
    });
    await this.prisma.room.update({
      where: { id: room.id },
      data: { coHostId: null },
    });
    await this.syncRoomAuthority(room.id);
    this.stateChanged(room.id);
    return {
      message: 'Co-host removed',
      co_host_id: null,
      admin_ids: await this.staffAdminIds(room.id),
    };
  }

  /** Host-only: appoint up to STAFF_ADMIN_LIMIT room staff admins (separate from 1 co-host). */
  async addStaffAdmin(actorId: bigint, id: string, targetId: bigint) {
    const room = await this.findRoom(id);
    this.assertHostAuthority(room, actorId);
    if (
      targetId === room.hostId ||
      targetId === room.ownerId ||
      targetId === room.coHostId ||
      targetId === room.actingHostId
    ) {
      throw new BadRequestException({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Host, owner, and co-host already have elevated access — pick another member',
        },
      });
    }
    await this.requireActiveMember(room.id, targetId);
    const existing = await this.prisma.roomStaffAdmin.findUnique({
      where: { roomId_userId: { roomId: room.id, userId: targetId } },
    });
    if (!existing) {
      const count = await this.prisma.roomStaffAdmin.count({ where: { roomId: room.id } });
      if (count >= STAFF_ADMIN_LIMIT) {
        throw new BadRequestException({
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: `A room can have at most ${STAFF_ADMIN_LIMIT} admins (plus 1 co-host)`,
          },
        });
      }
      await this.prisma.roomStaffAdmin.create({
        data: { roomId: room.id, userId: targetId },
      });
    }
    await this.syncRoomAuthority(room.id);
    this.stateChanged(room.id);
    return {
      message: 'Admin assigned',
      admin_ids: await this.staffAdminIds(room.id),
      admin_limit: STAFF_ADMIN_LIMIT,
      co_host_id: room.coHostId ? Number(room.coHostId) : null,
    };
  }

  async removeStaffAdmin(actorId: bigint, id: string, targetId: bigint) {
    const room = await this.findRoom(id);
    this.assertHostAuthority(room, actorId);
    await this.prisma.roomStaffAdmin.deleteMany({
      where: { roomId: room.id, userId: targetId },
    });
    await this.syncRoomAuthority(room.id);
    this.stateChanged(room.id);
    return {
      message: 'Admin removed',
      admin_ids: await this.staffAdminIds(room.id),
      admin_limit: STAFF_ADMIN_LIMIT,
      co_host_id: room.coHostId ? Number(room.coHostId) : null,
    };
  }

  private async staffAdminIds(roomId: string): Promise<number[]> {
    const rows = await this.prisma.roomStaffAdmin.findMany({
      where: { roomId },
      orderBy: { id: 'asc' },
      select: { userId: true },
    });
    return rows.map((r) => Number(r.userId));
  }

  /**
   * The host role never moves: the owner is always the host and an acting host covers while
   * they are away. Only the owner's own reclaim is accepted (released apps call it on join).
   */
  async transferHost(actorId: bigint, id: string, targetId: bigint) {
    const room = await this.findRoom(id);
    if (room.ownerId !== actorId || targetId !== actorId) {
      throw new ForbiddenException({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Host cannot be transferred. The room owner is always the host.' },
      });
    }
    if (room.hostId === actorId) return { message: 'Host transferred' };
    await this.requireActiveMember(room.id, actorId);
    const reclaim = await this.prisma.$transaction((tx) =>
      this.reclaimHostForOwner(tx, room.id, actorId),
    );
    if (!reclaim.reclaimed) {
      throw new ForbiddenException({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Room is not live' },
      });
    }
    await this.syncRoomAuthority(room.id);
    if (reclaim.previousHostId != null) {
      const snap = await this.seatsSnapshot(room.id, actorId, room.maxSeats);
      this.events.emitSeatUpdated(room.id, snap);
      this.stateChanged(room.id);
    }
    return {
      message: 'Host transferred',
      host_reclaimed_from:
        reclaim.previousHostId != null ? Number(reclaim.previousHostId) : null,
    };
  }

  async seats(userId: bigint | null | undefined, id: string) {
    const room = await this.findRoom(id);
    await this.ensureSeats(room.id, room.maxSeats);
    return this.seatsSnapshot(room.id, userId, room.maxSeats);
  }

  /**
   * Self seat take. Allowed for host/co-host, for anyone in "direct" mode, and for any member
   * who already holds a seat (seat switch) — switching never needs host approval.
   * First-time seating is CP/BCP aware (see [resolveCpAwareSeat]); a switch goes exactly
   * where the user asked.
   */
  async takeSeat(userId: bigint, id: string, seatIndex: number) {
    const room = await this.findRoom(id);
    this.assertSeatIndex(room, seatIndex);
    const member = await this.requireActiveMember(room.id, userId);
    const seatMode = (room.seatMode || SEAT_MODE_REQUEST).toLowerCase();
    const currentSeat = await this.prisma.seat.findFirst({
      where: { roomId: room.id, userId, seatIndex: { lt: room.maxSeats } },
      select: { seatIndex: true },
    });
    const isSwitch = currentSeat != null;
    const canSelfSeat =
      ['host', 'co_host'].includes(member.role) ||
      isSwitch ||
      (seatMode === SEAT_MODE_DIRECT && ['listener', 'speaker'].includes(member.role));
    if (!canSelfSeat) {
      throw new ForbiddenException({
        success: false,
        error: {
          code: 'FORBIDDEN',
          message: 'Audience cannot take a seat. Wait for host to assign.',
        },
      });
    }
    const placement = isSwitch
      ? { seatIndex, cpAdjusted: false }
      : await this.resolveCpAwareSeat(room, userId, seatIndex);
    const assigned = await this.occupySeatWithFallback(
      room,
      userId,
      seatIndex,
      placement,
    );
    await this.syncRoomAuthority(room.id);
    const snap = await this.seatsSnapshot(room.id, userId, room.maxSeats);
    this.events.emitSeatUpdated(room.id, snap);
    this.stateChanged(room.id);
    const agoraUid = this.agoraUid(userId);
    const token = this.agora.buildToken(room.agoraChannelName, agoraUid, true);
    return {
      ...snap,
      ...token,
      rtc_role: 'publisher',
      assigned_seat_index: assigned.seatIndex,
      cp_adjusted: assigned.cpAdjusted,
    };
  }

  /**
   * Host / co-host seats [targetId] (request approval or accepted invite). CP/BCP aware when the
   * target is not seated yet. The response carries no Agora token: it would be the TARGET's
   * token, and the actor's client renews its own engine with any token in a seats response.
   * The target fetches its own publisher token via GET /rooms/:id/token after the grant.
   */
  async assignSeat(
    actorId: bigint,
    id: string,
    seatIndex: number,
    targetId: bigint,
  ) {
    const room = await this.findRoom(id);
    this.assertHostOrCoHost(room, actorId);
    this.assertSeatIndex(room, seatIndex);
    await this.requireActiveMember(room.id, targetId);
    const alreadySeated = await this.prisma.seat.findFirst({
      where: { roomId: room.id, userId: targetId, seatIndex: { lt: room.maxSeats } },
      select: { seatIndex: true },
    });
    const placement = alreadySeated
      ? { seatIndex, cpAdjusted: false }
      : await this.resolveCpAwareSeat(room, targetId, seatIndex);
    const assigned = await this.occupySeatWithFallback(
      room,
      targetId,
      seatIndex,
      placement,
    );
    await this.syncRoomAuthority(room.id);
    const snap = await this.seatsSnapshot(room.id, actorId, room.maxSeats);
    this.events.emitSeatUpdated(room.id, snap);
    this.stateChanged(room.id);
    return {
      ...snap,
      assigned_user_id: Number(targetId),
      assigned_seat_index: assigned.seatIndex,
      cp_adjusted: assigned.cpAdjusted,
    };
  }

  /**
   * Claims [placement.seatIndex]; if a CP-adjusted seat was lost to a concurrent claim, falls
   * back once to the seat the user actually asked for (normal SEAT_TAKEN rules apply there).
   */
  private async occupySeatWithFallback(
    room: { id: string; hostId: bigint | null; ownerId: bigint },
    userId: bigint,
    requestedSeat: number,
    placement: { seatIndex: number; cpAdjusted: boolean },
  ): Promise<{ seatIndex: number; cpAdjusted: boolean }> {
    try {
      await this.occupySeat(room, userId, placement.seatIndex, 'speaker');
      return placement;
    } catch (e) {
      const code = (e as { response?: { error?: { code?: string } } })?.response
        ?.error?.code;
      if (!placement.cpAdjusted || code !== 'SEAT_TAKEN') throw e;
      await this.occupySeat(room, userId, requestedSeat, 'speaker');
      return { seatIndex: requestedSeat, cpAdjusted: false };
    }
  }

  /** Seat index must be an integer inside the room's current capacity. */
  private assertSeatIndex(room: { maxSeats: number }, seatIndex: number) {
    if (!Number.isInteger(seatIndex) || seatIndex < 0 || seatIndex >= room.maxSeats) {
      throw new BadRequestException({
        success: false,
        error: {
          code: 'INVALID_SEAT',
          message: `Seat must be between 1 and ${room.maxSeats}`,
        },
      });
    }
  }

  /**
   * CP/BCP seating: when an active CP/BCP partner of [userId] is already seated, the user is
   * placed on a free same-row seat beside that partner, whatever seat they asked for. CP wins
   * over BCP, then the lowest partner seat. Seat 0 (host) is never handed to a guest. When no
   * neighbour is free the requested seat is used unchanged. The room host is never relocated.
   */
  private async resolveCpAwareSeat(
    room: { id: string; hostId: bigint | null; ownerId: bigint; maxSeats: number },
    userId: bigint,
    requested: number,
  ): Promise<{ seatIndex: number; cpAdjusted: boolean }> {
    const unchanged = { seatIndex: requested, cpAdjusted: false };
    if (userId === room.hostId || userId === room.ownerId) return unchanged;
    try {
      const rels = await this.prisma.userRelationship.findMany({
        where: {
          status: 'active',
          relationshipType: { code: { in: [...CP_SEAT_TYPE_CODES] } },
          OR: [{ userLowId: userId }, { userHighId: userId }],
        },
        select: {
          userLowId: true,
          userHighId: true,
          relationshipType: { select: { code: true } },
        },
      });
      if (!rels.length) return unchanged;
      const partnerRank = new Map<string, number>();
      for (const r of rels) {
        const partner = r.userLowId === userId ? r.userHighId : r.userLowId;
        const rank = (CP_SEAT_TYPE_CODES as readonly string[]).indexOf(
          r.relationshipType.code.toLowerCase(),
        );
        if (rank < 0) continue;
        const key = partner.toString();
        const prev = partnerRank.get(key);
        if (prev === undefined || rank < prev) partnerRank.set(key, rank);
      }

      const [seats, activeMembers] = await Promise.all([
        this.prisma.seat.findMany({
          where: { roomId: room.id, seatIndex: { lt: room.maxSeats } },
          select: { seatIndex: true, userId: true, isLocked: true },
        }),
        this.prisma.roomMember.findMany({
          where: { roomId: room.id, isActive: true },
          select: { userId: true },
        }),
      ]);
      const active = new Set(activeMembers.map((m) => m.userId.toString()));
      // Live occupancy exactly as seatsSnapshot renders it (orphans free, host shown on 0).
      const occupant = new Map<number, string>();
      for (const s of seats) {
        if (s.userId && active.has(s.userId.toString())) {
          occupant.set(s.seatIndex, s.userId.toString());
        } else if (s.isLocked) {
          occupant.set(s.seatIndex, 'locked'); // never placed on a locked seat
        }
      }
      const hostKey = (room.hostId ?? room.ownerId).toString();
      if (!occupant.has(0) && active.has(hostKey)) occupant.set(0, hostKey);

      return pickCpSeat({
        occupant,
        partnerRank,
        me: userId.toString(),
        requested,
        maxSeats: room.maxSeats,
      });
    } catch (e) {
      // Relationship lookup must never block normal seating.
      this.logger.warn(`CP seat resolve failed room=${room.id}: ${String(e)}`);
      return unchanged;
    }
  }

  async leaveSeat(userId: bigint, id: string) {
    const room = await this.findRoom(id);
    this.stateChanged(room.id);
    await this.prisma.seat.updateMany({
      where: { roomId: room.id, userId },
      data: { userId: null, isMuted: false, mutedByUserId: null },
    });
    const member = await this.prisma.roomMember.findUnique({
      where: { roomId_userId: { roomId: room.id, userId } },
    });
    if (member && member.role === 'speaker') {
      await this.prisma.roomMember.update({
        where: { id: member.id },
        data: { role: 'listener', seatIndex: null },
      });
    } else if (member) {
      await this.prisma.roomMember.update({
        where: { id: member.id },
        data: { seatIndex: null },
      });
    }
    const snap = await this.seatsSnapshot(room.id, userId, room.maxSeats);
    this.events.emitSeatUpdated(room.id, snap);
    this.stateChanged(room.id);
    // Already gone (they joined another room): no voice token, app versions up to 1.8.5 would use this
    // late reply for the new room and play the old room's voice there.
    if (!member?.isActive) return snap;
    const agoraUid = this.agoraUid(userId);
    const isPublisher = ['host', 'co_host'].includes(member.role);
    const token = this.agora.buildToken(room.agoraChannelName, agoraUid, isPublisher);
    return { ...snap, ...token, rtc_role: isPublisher ? 'publisher' : 'audience' };
  }

  async freeSeat(actorId: bigint, id: string, seatIndex: number) {
    const room = await this.findRoom(id);
    await this.assertHostCoHostOrStaffAdmin(room, actorId);
    this.assertSeatIndex(room, seatIndex);
    const seat = await this.prisma.seat.findUnique({
      where: { roomId_seatIndex: { roomId: room.id, seatIndex } },
    });
    if (seat?.userId && seat.userId === room.hostId) {
      throw new ForbiddenException({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Cannot evict the host' },
      });
    }
    const demoted = seat?.userId ?? null;
    if (demoted) {
      this.stateChanged(room.id);
      await this.prisma.seat.update({
        where: { id: seat!.id },
        data: { userId: null, isMuted: false, mutedByUserId: null },
      });
      await this.prisma.roomMember.updateMany({
        where: { roomId: room.id, userId: demoted, role: 'speaker' },
        data: { role: 'listener', seatIndex: null },
      });
    }
    const snap = await this.seatsSnapshot(room.id, actorId, room.maxSeats);
    this.events.emitSeatUpdated(room.id, snap);
    this.stateChanged(room.id);
    return { ...snap, demoted_user_id: demoted ? Number(demoted) : null };
  }

  /** Host / co-host locks an empty seat (nobody can sit or be seated there) or unlocks it. */
  async lockSeat(actorId: bigint, id: string, seatIndex: number, locked: boolean) {
    const room = await this.findRoom(id);
    this.assertHostOrCoHost(room, actorId);
    this.assertSeatIndex(room, seatIndex);
    if (seatIndex === 0) {
      throw new ForbiddenException({
        success: false,
        error: { code: 'HOST_SEAT_RESERVED', message: 'The host seat cannot be locked' },
      });
    }
    await this.ensureSeats(room.id, undefined);
    const seat = await this.prisma.seat.findUnique({
      where: { roomId_seatIndex: { roomId: room.id, seatIndex } },
    });
    if (!seat)
      throw new NotFoundException({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Seat not found' },
      });
    if (locked && seat.userId) {
      const present = await this.prisma.roomMember.findFirst({
        where: { roomId: room.id, userId: seat.userId, isActive: true },
        select: { id: true },
      });
      if (present) {
        throw new BadRequestException({
          success: false,
          error: { code: 'SEAT_OCCUPIED', message: 'Remove the user from this seat first' },
        });
      }
    }
    this.stateChanged(room.id);
    // Only an empty (or left-behind) seat is locked; drop any stale occupant with it.
    await this.prisma.seat.update({
      where: { id: seat.id },
      data: locked
        ? { isLocked: true, userId: null, isMuted: false, mutedByUserId: null }
        : { isLocked: false },
    });
    const snap = await this.seatsSnapshot(room.id, actorId, room.maxSeats);
    this.events.emitSeatUpdated(room.id, snap);
    this.stateChanged(room.id);
    return snap;
  }

  async muteSeat(
    actorId: bigint,
    id: string,
    seatIndex: number,
    muted: boolean,
  ) {
    const room = await this.findRoom(id);
    this.assertSeatIndex(room, seatIndex);
    const seat = await this.prisma.seat.findUnique({
      where: { roomId_seatIndex: { roomId: room.id, seatIndex } },
    });
    if (!seat)
      throw new NotFoundException({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Seat not found' },
      });
    const isHost = room.hostId === actorId;
    const isCoHost = room.coHostId === actorId || room.actingHostId === actorId;
    const isStaffAdmin =
      !isHost &&
      !isCoHost &&
      !!(await this.prisma.roomStaffAdmin.findUnique({
        where: { roomId_userId: { roomId: room.id, userId: actorId } },
      }));
    const isSelf = seat.userId === actorId;
    if (!isHost && !isCoHost && !isStaffAdmin && !isSelf) {
      throw new ForbiddenException({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Cannot mute this seat' },
      });
    }
    if (
      isSelf &&
      !isHost &&
      seat.mutedByUserId &&
      seat.mutedByUserId !== actorId
    ) {
      throw new ForbiddenException({
        success: false,
        error: { code: 'HOST_MUTED', message: 'You were muted by the host' },
      });
    }
    if (isCoHost && !isHost && seat.userId === room.hostId) {
      throw new ForbiddenException({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Cannot mute the host' },
      });
    }
    this.stateChanged(room.id);
    await this.prisma.$transaction(async (tx) => {
      await tx.seat.update({
        where: { id: seat.id },
        data: {
          isMuted: muted,
          mutedByUserId: muted ? actorId : null,
        },
      });
      // Remember a host/co-host/admin mute on the member so leaving the seat or the room and
      // sitting again cannot clear it; any authorised unmute clears it. Self-mute is not stored.
      if (seat.userId && (!muted || !isSelf)) {
        await tx.roomMember.updateMany({
          where: { roomId: room.id, userId: seat.userId },
          data: { hostMutedByUserId: muted ? actorId : null },
        });
      }
    });
    const snap = await this.seatsSnapshot(room.id, actorId, room.maxSeats);
    this.events.emitSeatUpdated(room.id, snap);
    this.stateChanged(room.id);
    return { ...snap, muted_by_user_id: muted ? Number(actorId) : null };
  }

  async reduceSeats(actorId: bigint, id: string) {
    const room = await this.findRoom(id);
    this.assertHostAuthority(room, actorId);
    if (room.maxSeats <= 1) {
      throw new BadRequestException({
        success: false,
        error: { code: 'MIN_SEATS', message: 'Minimum 1 seat' },
      });
    }
    const last = room.maxSeats - 1;
    await this.trimSeatsAbove(room.id, last);
    await this.prisma.room.update({
      where: { id: room.id },
      data: { maxSeats: last },
    });
    const snap = await this.seatsSnapshot(room.id, actorId, last);
    this.events.emitSeatUpdated(room.id, snap);
    this.stateChanged(room.id);
    return { ...snap, message: 'Seat removed' };
  }

  /**
   * Host-only: set absolute max_seats (1–20). Creates missing seat rows on increase;
   * frees and deletes seats beyond the new max on decrease.
   */
  async setSeatCapacity(actorId: bigint, id: string, requested: number) {
    const room = await this.findRoom(id);
    this.assertHostAuthority(room, actorId);
    if (!Number.isFinite(requested)) {
      throw new BadRequestException({
        success: false,
        error: { code: 'INVALID_MAX_SEATS', message: 'max_seats must be 1–20' },
      });
    }
    const next = Math.min(Math.max(Math.trunc(requested), 1), 20);
    if (next === room.maxSeats) {
      const snap = await this.seatsSnapshot(room.id, actorId, next);
      return { ...snap, message: 'Seat capacity unchanged' };
    }
    if (next < room.maxSeats) {
      await this.trimSeatsAbove(room.id, next);
    }
    await this.prisma.room.update({
      where: { id: room.id },
      data: { maxSeats: next },
    });
    if (next > room.maxSeats) {
      await this.ensureSeats(room.id, next);
      this.stateChanged(room.id);
    }
    const snap = await this.seatsSnapshot(room.id, actorId, next);
    this.events.emitSeatUpdated(room.id, snap);
    this.stateChanged(room.id);
    return {
      ...snap,
      message:
        next > room.maxSeats
          ? 'Seat capacity expanded'
          : 'Seat capacity reduced',
    };
  }

  /** Free occupants and delete seat rows with index >= keepCount. */
  private async trimSeatsAbove(roomId: string, keepCount: number) {
    this.stateChanged(roomId);
    await this.prisma.seat.updateMany({
      where: { roomId, seatIndex: { gte: keepCount } },
      data: { userId: null, isMuted: false, mutedByUserId: null },
    });
    await this.prisma.seat.deleteMany({
      where: { roomId, seatIndex: { gte: keepCount } },
    });
    await this.prisma.roomMember.updateMany({
      where: {
        roomId,
        seatIndex: { gte: keepCount },
        isActive: true,
      },
      data: { seatIndex: null, role: 'listener' },
    });
  }

  async stickers(userId?: bigint | null) {
    let rows = await this.prisma.sticker.findMany({
      where: { isActive: true },
      orderBy: { id: 'asc' },
    });
    if (rows.length === 0) {
      await this.prisma.sticker.createMany({
        data: [
          { name: 'Wave', coinCost: 0, imageUrl: 'https://media.giphy.com/media/hvRJCLFzcasrR4ia7z/200w.gif' },
          { name: 'Heart', coinCost: 0, imageUrl: 'https://media.giphy.com/media/l4FGzFhVty9Q0cyxq/200w.gif' },
          { name: 'Fire', coinCost: 50, imageUrl: 'https://media.giphy.com/media/3o72F8t9TDi2xVnxOE/200w.gif' },
          { name: 'Clap', coinCost: 0, imageUrl: 'https://media.giphy.com/media/artj92V8o75VPL7AeQ/200w.gif' },
          { name: 'Crown', coinCost: 100, imageUrl: 'https://media.giphy.com/media/26FPLMDDN5fJCir0A/200w.gif' },
          { name: 'Cool', coinCost: 20, imageUrl: 'https://media.giphy.com/media/d31w24psGYeekCZy/200w.gif' },
          { name: 'Party', coinCost: 30, imageUrl: 'https://media.giphy.com/media/artj92V8o75VPL7AeQ/200w.gif' },
          { name: 'Kiss', coinCost: 50, imageUrl: 'https://media.giphy.com/media/Eiaj048pggjySP0sQz/200w.gif' },
        ],
      });
      rows = await this.prisma.sticker.findMany({
        where: { isActive: true },
        orderBy: { id: 'asc' },
      });
    }
    const owned = userId
      ? await this.prisma.userUnlockedSticker.findMany({
          where: { userId },
        })
      : [];
    const ownedIds = new Set(owned.map((o) => o.stickerId.toString()));

    return {
      stickers: rows.map((s) => {
        // SVIP-level stickers are a member perk: the level check is the price.
        const isFree = s.coinCost === 0 || s.requiredSvipLevel > 0;
        return {
          id: Number(s.id),
          name: s.name,
          coin_cost: s.coinCost,
          is_free: isFree,
          required_svip_level: s.requiredSvipLevel,
          ...catalogClientFields(s.imageUrl, s.animationUrl),
          owned: isFree || ownedIds.has(s.id.toString()),
        };
      }),
    };
  }

  async purchaseSticker(userId: bigint, stickerId: bigint) {
    const sticker = await this.prisma.sticker.findFirst({
      where: { id: stickerId, isActive: true },
    });
    if (!sticker) {
      throw new NotFoundException({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Sticker not found' },
      });
    }
    if (sticker.coinCost > 0) {
      await this.prisma.$transaction(async (tx) => {
        const already = await tx.userUnlockedSticker.findUnique({
          where: { userId_stickerId: { userId, stickerId } },
        });
        if (already) return;
        try {
          await this.ledger.debitCoins(
            tx,
            userId,
            sticker.coinCost,
            'STICKER',
            `Sticker: ${sticker.name}`,
            `sticker_${userId}_${sticker.id}`,
            undefined,
            {
              source: 'store',
              currency: 'coins',
              sticker_id: Number(sticker.id),
            },
            'store',
          );
        } catch (e) {
          if ((e as { code?: string }).code === 'INSUFFICIENT_BALANCE') {
            throw new BadRequestException({
              success: false,
              error: {
                code: 'INSUFFICIENT_BALANCE',
                message: 'Insufficient coin balance',
              },
            });
          }
          throw e;
        }
        await tx.userUnlockedSticker.upsert({
          where: { userId_stickerId: { userId, stickerId } },
          create: { userId, stickerId, coinsPaid: sticker.coinCost },
          update: {},
        });
      });
    } else {
      await this.prisma.userUnlockedSticker.upsert({
        where: { userId_stickerId: { userId, stickerId } },
        create: { userId, stickerId, coinsPaid: 0 },
        update: {},
      });
    }
    return {
      sticker_id: Number(sticker.id),
      owned: true,
      coins_paid: sticker.coinCost,
    };
  }

  async sendSticker(
    userId: bigint,
    id: string,
    body: {
      sticker_id: number | string;
      receiver_id?: number;
      quantity?: number;
    },
  ) {
    const room = await this.findRoom(id);
    await this.requireActiveMember(room.id, userId);
    const sticker = await this.prisma.sticker.findFirst({
      where: { id: BigInt(body.sticker_id), isActive: true },
    });
    if (!sticker) {
      throw new NotFoundException({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Sticker not found' },
      });
    }
    await assertSvipLevel(this.prisma, userId, sticker.requiredSvipLevel, 'use SVIP emoji');
    if (sticker.coinCost > 0 && sticker.requiredSvipLevel === 0) {
      const owned = await this.prisma.userUnlockedSticker.findUnique({
        where: { userId_stickerId: { userId, stickerId: sticker.id } },
      });
      if (!owned) {
        throw new ForbiddenException({
          success: false,
          error: { code: 'NOT_OWNED', message: 'Sticker not owned' },
        });
      }
    }
    const quantity = Math.min(Math.max(Number(body.quantity ?? 1), 1), 100);
    return {
      sticker_id: Number(sticker.id),
      quantity,
      ...catalogClientFields(sticker.imageUrl, sticker.animationUrl),
      total_cost: 0,
      owned: true,
    };
  }

  private async occupySeat(
    room: { id: string; hostId: bigint | null; ownerId: bigint },
    userId: bigint,
    seatIndex: number,
    role: RoomMemberRole,
  ) {
    // Seat 0 is the host tile on every client; a guest there would be hidden/fought over.
    if (seatIndex === 0 && userId !== room.hostId && userId !== room.ownerId) {
      throw new ForbiddenException({
        success: false,
        error: { code: 'HOST_SEAT_RESERVED', message: 'Seat 1 is reserved for the host' },
      });
    }
    await this.ensureSeats(room.id, undefined);
    this.stateChanged(room.id);
    return this.prisma.$transaction(async (tx) => {
      // Seat mic state is stored here and published to everyone (live room state):
      // - a host/co-host/admin mute follows the user to their new seat (switching can't escape it)
      // - switching seats keeps the user's own mute state
      // - a first sit starts with the mic OFF (muted by themselves) — the member turns it on
      const held = await tx.seat.findMany({
        where: { roomId: room.id, userId },
        select: { isMuted: true, mutedByUserId: true },
      });
      const fromSeat = held.find(
        (h) => h.isMuted && h.mutedByUserId != null && h.mutedByUserId !== userId,
      );
      // Remembered on the member: survives leaving the seat / room (closes the re-sit escape).
      const memberMute = await tx.roomMember.findUnique({
        where: { roomId_userId: { roomId: room.id, userId } },
        select: { hostMutedByUserId: true },
      });
      const imposed = fromSeat
        ? { mutedByUserId: fromSeat.mutedByUserId }
        : memberMute?.hostMutedByUserId != null && memberMute.hostMutedByUserId !== userId
          ? { mutedByUserId: memberMute.hostMutedByUserId }
          : null;
      const switching = held[0];
      const micState = imposed
        ? { isMuted: true, mutedByUserId: imposed.mutedByUserId }
        : switching
          ? { isMuted: switching.isMuted, mutedByUserId: switching.isMuted ? userId : null }
          : { isMuted: true, mutedByUserId: userId };

      await tx.seat.updateMany({
        where: { roomId: room.id, userId, seatIndex: { not: seatIndex } },
        data: { userId: null, isMuted: false, mutedByUserId: null },
      });

      const target = await tx.seat.findUnique({
        where: { roomId_seatIndex: { roomId: room.id, seatIndex } },
        select: { isLocked: true },
      });
      if (target?.isLocked) {
        throw new ForbiddenException({
          success: false,
          error: { code: 'SEAT_LOCKED', message: 'This seat is locked by the host' },
        });
      }

      const claim = await tx.seat.updateMany({
        where: {
          roomId: room.id,
          seatIndex,
          isLocked: false,
          OR: [{ userId: null }, { userId }],
        },
        data: {
          userId,
          lastHeartbeatAt: new Date(),
          isMuted: micState.isMuted,
          mutedByUserId: micState.mutedByUserId,
        },
      });

      if (claim.count === 0) {
        throw new BadRequestException({
          success: false,
          error: { code: 'SEAT_TAKEN', message: 'Seat already taken' },
        });
      }

      await tx.roomMember.updateMany({
        where: { roomId: room.id, userId },
        data: { seatIndex },
      });
      // Only audience is promoted; host / co-host keep their role when they sit or switch.
      await tx.roomMember.updateMany({
        where: { roomId: room.id, userId, role: 'listener' },
        data: { role: role === 'listener' ? 'speaker' : role },
      });
    });
  }

  private seatFrameFields(
    frame:
      | {
          imageUrl: string | null;
          animationUrl: string | null;
          compositeMode: string | null;
        }
      | null
      | undefined,
  ) {
    if (!frame) {
      return {
        selected_frame_url: null,
        selected_frame_url_lite: null,
        selected_frame_url_hq: null,
        selected_frame_animation_url: null,
        selected_frame_media_type: null,
        selected_frame_composite: null,
      };
    }
    const media = presentFrameMedia(
      frame.imageUrl,
      frame.animationUrl,
      frame.compositeMode,
    );
    return {
      selected_frame_url: media.preview_url,
      selected_frame_url_lite: media.animation_url_lite,
      selected_frame_url_hq: media.preview_url,
      selected_frame_animation_url: media.animation_url,
      selected_frame_media_type: media.media_type,
      selected_frame_composite: media.composite,
    };
  }

  /**
   * Seats as everyone sees them — shared by GET /seats and the live state document, so both
   * always agree. Read-only: occupants who are no longer active members show as empty (the
   * cleanup job repairs the rows); seat 0 shows the live host when it is otherwise empty.
   */
  private async liveSeats(roomId: string, maxSeats: number): Promise<LiveSeat[]> {
    const seats = await this.prisma.seat.findMany({
      where: { roomId, seatIndex: { lt: maxSeats } },
      include: { user: { include: { selectedFrame: true, selectedRoleFrame: true, svip: true, selectedEntryBar: true } } },
      orderBy: { seatIndex: 'asc' },
    });
    const activeMembers = await this.prisma.roomMember.findMany({
      where: { roomId, isActive: true },
      select: { userId: true },
    });
    const activeIds = new Set(activeMembers.map((m) => m.userId.toString()));

    const liveSeats = seats.map((s) => {
      if (s.userId && !activeIds.has(s.userId.toString())) {
        return { ...s, userId: null, user: null, isMuted: false, mutedByUserId: null };
      }
      return s;
    });

    // Ensure Seat 0 is always populated with the room host/owner if unoccupied
    const seatZero = liveSeats.find((s) => s.seatIndex === 0);
    if (!seatZero || !seatZero.userId) {
      const room = await this.prisma.room.findUnique({
        where: { id: roomId },
        include: {
          host: { include: { selectedFrame: true, selectedRoleFrame: true, svip: true, selectedEntryBar: true } },
          owner: { include: { selectedFrame: true, selectedRoleFrame: true, svip: true, selectedEntryBar: true } },
        },
      });
      const hostUser = room?.host ?? room?.owner;
      const hostSeatedElsewhere =
        !!hostUser && liveSeats.some((s) => s.userId === hostUser.id);
      if (hostUser && activeIds.has(hostUser.id.toString()) && !hostSeatedElsewhere) {
        if (seatZero) {
          seatZero.userId = hostUser.id;
          (seatZero as any).user = hostUser;
        } else {
          liveSeats.unshift({
            id: BigInt(0),
            roomId,
            seatIndex: 0,
            userId: hostUser.id,
            user: hostUser,
            isMuted: false,
            mutedByUserId: null,
            isLocked: false,
            createdAt: new Date(),
            updatedAt: new Date(),
          } as any);
        }
      }
    }

    return liveSeats.map((s) => ({
        seat_index: s.seatIndex,
        user_id: s.userId ? Number(s.userId) : null,
        display_id: s.userId ? (s.user?.displayId ?? null) : null,
        agora_uid: s.userId ? this.agoraUid(s.userId) : null,
        display_name: s.user?.displayName ?? s.user?.name ?? null,
        avatar: s.user?.avatarUrl ?? null,
        avatar_url: s.user?.avatarUrl ?? null,
        is_muted: s.isMuted,
        muted_by_user_id: s.mutedByUserId ? Number(s.mutedByUserId) : null,
        is_locked: s.isLocked,
        selected_frame_id: s.user?.selectedFrameId
          ? Number(s.user.selectedFrameId)
          : null,
        ...this.seatFrameFields(s.user?.selectedFrame),
        ...(s.user ? this.roleBadgeFields(s.user as any) : {}),
        ...svipClientFields(s.userId ? (s.user as UserLite | null)?.svip : null),
        ...(s.user ? this.entryBarFields(s.user as UserLite) : {}),
        rtc_role: s.userId ? 'publisher' : null,
      }));
  }

  private async seatsSnapshot(
    roomId: string,
    viewerId: bigint | null | undefined,
    maxSeats: number,
  ) {
    const seats = await this.liveSeats(roomId, maxSeats);
    const member = viewerId
      ? await this.prisma.roomMember.findUnique({
          where: { roomId_userId: { roomId, userId: viewerId } },
        })
      : null;
    const seated = viewerId
      ? seats.find((s) => s.user_id != null && BigInt(s.user_id) === viewerId)
      : undefined;
    const role = member?.isActive ? member.role : 'listener';
    const rtc =
      seated || ['host', 'co_host', 'speaker'].includes(role)
        ? 'publisher'
        : 'audience';
    return {
      seats_version: await this.roomState.currentVersion(roomId),
      seats,
      max_seats: maxSeats,
      viewer: {
        user_id: Number(viewerId),
        is_seated: !!seated,
        seat_index: seated?.seat_index ?? null,
        role,
        rtc_role: rtc,
      },
      rtc_role: rtc,
    };
  }

  /**
   * The room's complete live state (RoomStateService publishes it). Null when the room no
   * longer exists. Pure read of the database — the single definition of what a room looks like.
   */
  private async buildLiveState(roomId: string): Promise<LiveRoomState | null> {
    const room = await this.prisma.room.findUnique({
      where: { id: roomId },
      select: {
        id: true,
        displayId: true,
        isLive: true,
        hostId: true,
        ownerId: true,
        coHostId: true,
        actingHostId: true,
        maxSeats: true,
        seatMode: true,
        themeId: true,
      },
    });
    if (!room) return null;
    const hostId = room.hostId ?? room.ownerId;
    const [seats, adminIds, onlineCount, hostMember] = await Promise.all([
      room.isLive ? this.liveSeats(room.id, room.maxSeats) : Promise.resolve([] as LiveSeat[]),
      this.staffAdminIds(room.id),
      this.prisma.roomMember.count({ where: { roomId: room.id, isActive: true } }),
      this.prisma.roomMember.findFirst({
        where: { roomId: room.id, userId: hostId, isActive: true },
        select: { id: true },
      }),
    ]);
    const acting = room.isLive ? room.actingHostId : null;
    const coHostId = acting ?? room.coHostId;
    return {
      room_id: room.id,
      display_id: room.displayId,
      ended: !room.isLive,
      host_id: room.hostId != null ? Number(room.hostId) : null,
      owner_id: Number(room.ownerId),
      co_host_id: coHostId != null ? Number(coHostId) : null,
      acting_host_id: acting != null ? Number(acting) : null,
      host_present: room.isLive && !!hostMember,
      admin_ids: acting != null ? adminIds.filter((a) => a !== Number(acting)) : adminIds,
      max_seats: room.maxSeats,
      seat_mode: room.seatMode === SEAT_MODE_DIRECT ? SEAT_MODE_DIRECT : SEAT_MODE_REQUEST,
      theme_id: room.themeId != null ? Number(room.themeId) : null,
      online_count: room.isLive ? onlineCount : 0,
      seats,
    };
  }

  private async ensureSeats(roomId: string, maxSeats?: number) {
    const room = await this.prisma.room.findUniqueOrThrow({
      where: { id: roomId },
    });
    const target = maxSeats ?? room.maxSeats;
    const existing = await this.prisma.seat.findMany({ where: { roomId } });
    const have = new Set(existing.map((s) => s.seatIndex));
    const creates = [];
    for (let i = 0; i < target; i++) {
      if (!have.has(i)) creates.push({ roomId, seatIndex: i });
    }
    if (creates.length) await this.prisma.seat.createMany({ data: creates });
  }

  /**
   * The ONLY place members are timed out. Runs on one API container at a time (Redis lock):
   * - members silent longer than the admin timeout leave (seat freed, presence closed)
   * - a stale host hands seat 0 back (owner stays host) — same timeout, no special 45 s rule
   * - orphan seats (occupant no longer an active member) are repaired here, never on reads
   * Every affected room publishes its live state once.
   */
  private async cleanupStaleMembers() {
    const gate = await this.redis
      .getClient()
      .set('room_cleanup:lock', String(process.pid), 'EX', 25, 'NX')
      .catch(() => 'OK');
    if (!gate) return;
    const cutoff = new Date(Date.now() - (await this.memberTimeoutMs()));
    const touched = new Set<string>();

    // 1) Members (not the host) whose heartbeats stopped.
    const staleGuests = await this.prisma.roomMember.findMany({
      where: {
        isActive: true,
        lastHeartbeatAt: { lt: cutoff },
        role: { not: 'host' },
      },
      select: { id: true, roomId: true, userId: true },
      take: 500,
    });
    for (const m of staleGuests) {
      await this.prisma.$transaction([
        this.prisma.roomMember.update({
          where: { id: m.id },
          data: { role: 'listener', seatIndex: null, isActive: false },
        }),
        this.prisma.seat.updateMany({
          where: { roomId: m.roomId, userId: m.userId },
          data: { userId: null, isMuted: false, mutedByUserId: null },
        }),
      ]);
      await this.presence.closeActive(m.userId, m.roomId, 'stale_heartbeat');
      touched.add(m.roomId);
    }

    // 2) Stale hosts: seat 0 freed, owner remains host (see expireStaleHostRoom).
    const staleHostRooms = await this.prisma.room.findMany({
      where: {
        isLive: true,
        OR: [
          { hostLastHeartbeatAt: { lt: cutoff } },
          { hostLastHeartbeatAt: null, createdAt: { lt: cutoff } },
        ],
      },
      select: { id: true, hostId: true, isPermanent: true },
      take: 200,
    });
    for (const room of staleHostRooms) {
      try {
        if (await this.expireStaleHostRoom(room, cutoff)) touched.add(room.id);
      } catch (err) {
        this.logger.warn(
          `stale host cleanup failed for room ${room.id}: ${(err as Error).message}`,
        );
      }
    }

    // 3) Orphan seats: an occupant who is not an active member of that room.
    const orphans = await this.prisma.$queryRaw<Array<{ id: bigint; room_id: string }>>`
      SELECT s.id, s.room_id FROM seats s
      LEFT JOIN room_members m
        ON m.room_id = s.room_id AND m.user_id = s.user_id AND m.is_active = true
      WHERE s.user_id IS NOT NULL AND m.id IS NULL
      LIMIT 500`;
    if (orphans.length) {
      await this.prisma.seat.updateMany({
        where: { id: { in: orphans.map((o) => o.id) } },
        data: { userId: null, isMuted: false, mutedByUserId: null },
      });
      for (const o of orphans) touched.add(o.room_id);
    }

    for (const roomId of touched) {
      await this.syncRoomAuthority(roomId).catch((e) =>
        this.logger.warn(`authority sync failed for room ${roomId}: ${String(e)}`),
      );
      this.stateChanged(roomId);
    }
  }

  /**
   * Permanent public or agency-linked rooms stay live when empty (no host
   * heartbeat / zero active members). Only explicit Delete ends them.
   */
  private async isKeepAliveEmptyRoom(
    roomId: string,
    ownerId: bigint,
    isPermanent: boolean,
    client: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<boolean> {
    if (isPermanent) return true;
    const affiliation = await client.agencyAffiliation.findFirst({
      where: {
        roomOwnerId: ownerId,
        status: 'accepted',
        OR: [{ roomId }, { roomId: null }],
      },
      select: { id: true },
    });
    return !!affiliation;
  }

  /**
   * When the host stops heartbeating: deactivate the stale host member and free their seat.
   * The owner stays host; the caller re-resolves who acts for them (syncRoomAuthority).
   */
  private async expireStaleHostRoom(
    room: { id: string; hostId: bigint | null; isPermanent: boolean },
    cutoff: Date,
  ): Promise<boolean> {
    const changed = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<
        Array<{
          id: string;
          host_id: bigint | null;
          owner_id: bigint;
          is_permanent: boolean;
          is_live: boolean;
          host_last_heartbeat_at: Date | null;
        }>
      >`SELECT id, host_id, owner_id, is_permanent, is_live, host_last_heartbeat_at
        FROM rooms WHERE id = ${room.id}::uuid FOR UPDATE`;
      const row = locked[0];
      if (!row || !row.is_live) return false;

      const hb = row.host_last_heartbeat_at
        ? new Date(row.host_last_heartbeat_at).getTime()
        : 0;
      const stillStale = !hb || hb < cutoff.getTime();
      if (!stillStale) return false;

      const staleHostId = row.host_id;
      if (staleHostId) {
        const hostMember = await tx.roomMember.findFirst({
          where: {
            roomId: room.id,
            userId: staleHostId,
            isActive: true,
          },
        });
        if (
          hostMember &&
          hostMember.lastHeartbeatAt &&
          hostMember.lastHeartbeatAt.getTime() >= cutoff.getTime()
        ) {
          // Host member Heartbeat is fresh even if room column lagged — refresh room.
          await tx.room.update({
            where: { id: room.id },
            data: {
              hostLastHeartbeatAt: hostMember.lastHeartbeatAt,
              lastActivityAt: new Date(),
            },
          });
          return false;
        }

        await tx.roomMember.updateMany({
          where: { roomId: room.id, userId: staleHostId, isActive: true },
          data: { isActive: false, seatIndex: null, role: 'listener' },
        });
        await tx.seat.updateMany({
          where: { roomId: room.id, userId: staleHostId },
          data: { userId: null, isMuted: false, mutedByUserId: null },
        });
      }

      // The room owner is permanently the host; an acting host covers while they are away.
      if (row.host_id !== row.owner_id) {
        await tx.room.update({
          where: { id: room.id },
          data: { hostId: row.owner_id },
        });
      }
      return true;
    });

    if (changed && room.hostId) {
      await this.presence
        .closeActive(room.hostId, room.id, 'stale_heartbeat')
        .catch(() => undefined);
    }
    return changed;
  }

  /**
   * Re-resolves who acts for the host (room-authority.ts) under the room row lock and keeps
   * member roles in step: the acting host is a co_host member (publisher); someone who stops
   * acting goes back to speaker/listener unless they are the host's own co-host. Publishes
   * the room state when the acting host changed. Safe to call after any membership change.
   */
  private async syncRoomAuthority(roomId: string): Promise<void> {
    const changed = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<
        Array<{
          host_id: bigint | null;
          owner_id: bigint;
          co_host_id: bigint | null;
          acting_host_id: bigint | null;
          is_live: boolean;
          max_seats: number;
        }>
      >`SELECT host_id, owner_id, co_host_id, acting_host_id, is_live, max_seats
        FROM rooms WHERE id = ${roomId}::uuid FOR UPDATE`;
      const row = locked[0];
      if (!row) return false;

      let next: bigint | null = null;
      if (row.is_live) {
        const [members, admins, seats] = await Promise.all([
          tx.roomMember.findMany({
            where: { roomId, isActive: true },
            select: { userId: true },
          }),
          tx.roomStaffAdmin.findMany({
            where: { roomId },
            orderBy: { id: 'asc' },
            select: { userId: true },
          }),
          tx.seat.findMany({
            where: { roomId, userId: { not: null } },
            select: { seatIndex: true, userId: true },
          }),
        ]);
        next = resolveActingHost({
          hostId: row.host_id ?? row.owner_id,
          coHostId: row.co_host_id,
          currentActingId: row.acting_host_id,
          activeIds: new Set(members.map((m) => m.userId.toString())),
          adminIds: admins.map((a) => a.userId),
          seats: seats.map((x) => ({ seatIndex: x.seatIndex, userId: x.userId! })),
          maxSeats: row.max_seats,
        });
      }

      const prev = row.acting_host_id;
      if (next != null) {
        await tx.roomMember.updateMany({
          where: { roomId, userId: next, isActive: true, role: { not: 'co_host' } },
          data: { role: 'co_host' },
        });
      }
      if (prev === next) return false;

      await tx.room.update({ where: { id: roomId }, data: { actingHostId: next } });
      if (prev != null && prev !== row.co_host_id) {
        const seated = await tx.seat.findFirst({
          where: { roomId, userId: prev, seatIndex: { lt: row.max_seats } },
          select: { seatIndex: true },
        });
        await tx.roomMember.updateMany({
          where: { roomId, userId: prev, role: 'co_host' },
          data: { role: seated ? 'speaker' : 'listener' },
        });
      }
      this.logger.log(
        `room ${roomId} acting host ${prev ?? 'none'} -> ${next ?? 'none'}`,
      );
      return true;
    });
    if (changed) this.stateChanged(roomId);
  }

  private async findRoom(id: string, withUsers = false) {
    const include = withUsers
      ? {
          owner: personWithFrame,
          host: personWithFrame,
          coHost: personWithFrame,
          theme: true,
          _count: { select: { members: { where: { isActive: true } } } },
        }
      : {
          owner: personWithFrame,
          host: personWithFrame,
          coHost: personWithFrame,
          theme: true,
          _count: { select: { members: { where: { isActive: true } } } },
        };
    const room = id.includes('-')
      ? await this.prisma.room.findUnique({ where: { id }, include })
      : await this.prisma.room.findUnique({
          where: { displayId: id },
          include,
        });
    if (!room) {
      throw new NotFoundException({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Room not found' },
      });
    }
    return room;
  }

  private async requireActiveMember(roomId: string, userId: bigint) {
    const member = await this.prisma.roomMember.findFirst({
      where: { roomId, userId, isActive: true },
    });
    if (!member) {
      throw new ForbiddenException({
        success: false,
        error: { code: 'NOT_IN_ROOM', message: 'Join the room first' },
      });
    }
    return member;
  }

  private async activeBlock(roomId: string, userId: bigint) {
    return this.prisma.roomBlock.findFirst({
      where: {
        roomId,
        userId,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
    });
  }

  private async assertNotBlocked(roomId: string, userId: bigint) {
    const block = await this.activeBlock(roomId, userId);
    if (!block) return;
    if (block.kind === 'kick' && block.expiresAt) {
      const retry = Math.max(
        0,
        Math.ceil((block.expiresAt.getTime() - Date.now()) / 1000),
      );
      throw new ForbiddenException({
        success: false,
        error: {
          code: 'ROOM_KICK_COOLDOWN',
          message: 'You were recently kicked from this room',
          retry_after_seconds: retry,
        },
      });
    }
    throw new ForbiddenException({
      success: false,
      error: {
        code: 'ROOM_BLOCKED',
        message: 'You are blocked from this room',
      },
    });
  }

  /**
   * Restores the room owner as live host (row-locked). The previous host is
   * demoted to speaker and keeps their seat.
   */
  private async reclaimHostForOwner(
    tx: Prisma.TransactionClient,
    roomId: string,
    ownerId: bigint,
  ): Promise<{ reclaimed: boolean; previousHostId: bigint | null }> {
    const locked = await tx.$queryRaw<
      Array<{
        host_id: bigint | null;
        owner_id: bigint;
        co_host_id: bigint | null;
        is_live: boolean;
      }>
    >`SELECT host_id, owner_id, co_host_id, is_live FROM rooms WHERE id = ${roomId}::uuid FOR UPDATE`;
    const row = locked[0];
    if (!row || !row.is_live || row.owner_id !== ownerId) {
      return { reclaimed: false, previousHostId: null };
    }
    if (row.host_id === ownerId) {
      return { reclaimed: true, previousHostId: null };
    }
    const previousHostId = row.host_id;
    await tx.room.update({
      where: { id: roomId },
      data: {
        hostId: ownerId,
        coHostId: row.co_host_id === ownerId ? null : row.co_host_id,
        hostLastHeartbeatAt: new Date(),
      },
    });
    if (previousHostId != null) {
      await tx.roomMember.updateMany({
        where: { roomId, userId: previousHostId, role: 'host' },
        data: { role: 'speaker' },
      });
      // Seat 0 is the live-host seat on clients; move the previous host off it.
      const hostSeat = await tx.seat.findFirst({
        where: { roomId, seatIndex: 0, userId: previousHostId },
      });
      if (hostSeat) {
        const free = await tx.seat.findFirst({
          where: { roomId, seatIndex: { gt: 0 }, userId: null, isLocked: false },
          orderBy: { seatIndex: 'asc' },
        });
        await tx.seat.update({
          where: { id: hostSeat.id },
          data: { userId: null, isMuted: false, mutedByUserId: null },
        });
        if (free) {
          await tx.seat.update({
            where: { id: free.id },
            data: { userId: previousHostId, lastHeartbeatAt: new Date() },
          });
        }
        await tx.roomMember.updateMany({
          where: { roomId, userId: previousHostId },
          data: { seatIndex: free?.seatIndex ?? null },
        });
      }
    }
    await tx.roomMember.updateMany({
      where: { roomId, userId: ownerId },
      data: { role: 'host' },
    });
    return { reclaimed: true, previousHostId };
  }

  private assertHost(
    room: { ownerId: bigint; hostId: bigint | null },
    userId: bigint,
  ) {
    if (room.hostId !== userId) {
      throw new ForbiddenException({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Host only' },
      });
    }
  }

  /** Host, or the acting host while the host is away (see room-authority.ts). */
  private assertHostAuthority(
    room: { ownerId: bigint; hostId: bigint | null; actingHostId: bigint | null },
    userId: bigint,
  ) {
    if (room.hostId !== userId && room.actingHostId !== userId) {
      throw new ForbiddenException({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Host only' },
      });
    }
  }

  private assertHostOrCoHost(
    room: {
      ownerId: bigint;
      hostId: bigint | null;
      coHostId: bigint | null;
      actingHostId: bigint | null;
    },
    userId: bigint,
  ) {
    if (
      room.hostId !== userId &&
      room.coHostId !== userId &&
      room.actingHostId !== userId
    ) {
      throw new ForbiddenException({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Host or co-host only' },
      });
    }
  }

  /** Host, co-host, or appointed staff admin (mute / free seat). */
  private async assertHostCoHostOrStaffAdmin(
    room: {
      id: string;
      ownerId: bigint;
      hostId: bigint | null;
      coHostId: bigint | null;
      actingHostId: bigint | null;
    },
    userId: bigint,
  ) {
    if (
      room.hostId === userId ||
      room.coHostId === userId ||
      room.actingHostId === userId
    ) {
      return;
    }
    const admin = await this.prisma.roomStaffAdmin.findUnique({
      where: { roomId_userId: { roomId: room.id, userId } },
    });
    if (!admin) {
      throw new ForbiddenException({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Host, co-host, or admin only' },
      });
    }
  }

  private async uniqueDisplayId() {
    for (let i = 0; i < 20; i++) {
      const id = String(100000 + Math.floor(Math.random() * 900000));
      const exists = await this.prisma.room.findUnique({
        where: { displayId: id },
      });
      if (!exists) return id;
    }
    return String(Date.now()).slice(-6);
  }

  private agoraUid(userId: bigint) {
    return Number(userId % 2_147_483_647n);
  }

  async enrichRoomAgencyFields(
    roomId: string,
    ownerId: bigint,
  ): Promise<AgencyRoomMeta> {
    return resolveAgencyRoomMeta(this.prisma, ownerId, roomId);
  }

  private roleBadgeFields(user: UserLite) {
    const role = String(user.role ?? '').toLowerCase();
    if (!['agency', 'seller', 'admin'].includes(role) && !user.staffBadgeType) {
      return {
        role_badge: null as ReturnType<typeof buildRoleBadge>,
        role_badge_type: null as string | null,
        role_badge_label: null as string | null,
        role_frame: null as Record<string, unknown> | null,
        role_frame_url: null as string | null,
        role_frame_url_lite: null as string | null,
        role_frame_url_hq: null as string | null,
      };
    }
    const badge = buildRoleBadge(
      {
        role: (user.role as 'user' | 'seller' | 'admin' | 'agency') ?? 'user',
        country: user.country ?? null,
        staffBadgeType: user.staffBadgeType ?? null,
      },
      user.selectedRoleFrame,
    );
    let roleFrame: Record<string, unknown> | null = badge?.frame ?? null;
    let roleFrameUrl: string | null = null;
    let roleFrameUrlLite: string | null = null;
    if (user.selectedRoleFrame) {
      const media = presentFrameMedia(
        user.selectedRoleFrame.imageUrl,
        user.selectedRoleFrame.animationUrl,
        user.selectedRoleFrame.compositeMode,
      );
      roleFrame = {
        animation_url: media.animation_url,
        animation_url_lite: media.animation_url_lite,
        preview_url: media.preview_url,
        media_type: media.media_type,
        loop: media.loop,
        composite: media.composite,
      };
      roleFrameUrl = media.animation_url;
      roleFrameUrlLite = media.animation_url_lite;
    }
    return {
      role_badge: badge ? { ...badge, frame: roleFrame } : null,
      role_badge_type: badge?.type ?? null,
      role_badge_label: badge?.label ?? null,
      role_frame: roleFrame,
      role_frame_url: roleFrameUrl,
      role_frame_url_lite: roleFrameUrlLite,
      role_frame_url_hq: roleFrameUrl,
    };
  }

  private serializeMember(
    member: {
      id: bigint;
      roomId?: string;
      userId: bigint;
      role: string;
      seatIndex: number | null;
      agoraUid: number | null;
      joinedAt?: Date;
    },
    user: UserLite,
  ) {
    return {
      // Account id as `id` so clients that read `id` never confuse membership row ids.
      id: Number(member.userId),
      membership_id: Number(member.id),
      room_id: member.roomId,
      user_id: Number(member.userId),
      display_id: user.displayId ?? String(member.userId),
      role: member.role,
      seat_index: member.seatIndex,
      agora_uid: this.agoraUid(member.userId),
      display_name: user.displayName ?? user.name,
      avatar_url: user.avatarUrl,
      selected_frame_id: user.selectedFrameId
        ? Number(user.selectedFrameId)
        : null,
      ...selectedFrameClientFields(user.selectedFrame),
      ...this.roleBadgeFields(user),
      ...svipClientFields(user.svip),
      ...this.entryBarFields(user),
      joined_at: member.joinedAt?.toISOString(),
    };
  }

  private async isGlobalVideoEnabled(): Promise<boolean> {
    try {
      const setting = await cachedAdminSettings(this.prisma);
      const extra = (setting?.extraSettings as Record<string, unknown>) ?? {};
      return extra.room_video_enabled !== false;
    } catch {
      return true;
    }
  }

  private serializeUserLite(user: UserLite) {
    const label = user.displayName ?? user.name;
    return {
      id: Number(user.id),
      display_id: user.displayId ?? String(user.id),
      name: label,
      display_name: label,
      avatar_url: user.avatarUrl,
      selected_frame_id: user.selectedFrameId
        ? Number(user.selectedFrameId)
        : null,
      ...selectedFrameClientFields(user.selectedFrame),
      ...this.roleBadgeFields(user),
      ...svipClientFields(user.svip),
      ...this.entryBarFields(user),
    };
  }

  /**
   * Tells the room to play this member's entrance video. Written by the server after the join commits, so it does not
   * depend on the joiner's phone (an old app version never sent what the video needs). One per member per 45 s, so
   * reconnects and quick re-joins do not replay it. Never fails the join.
   */
  private async announceEntryBar(roomId: string, user: UserLite & { svip?: SvipChromeRow }, agoraUid: number) {
    try {
      const text = entryBarJoinCommand(
        user as Parameters<typeof entryBarJoinCommand>[0],
        svipLevelOf(user.svip),
        agoraUid,
      );
      if (!text) return;
      const fresh = await this.redis.getClient().set(`entry_evt:${roomId}:${user.id}`, '1', 'EX', 45, 'NX');
      if (fresh !== 'OK') return;
      await this.realtime.publishRoomEvent(roomId, { text });
    } catch (e) {
      this.logger.warn(`announceEntryBar(${roomId}, ${user.id}) failed: ${String(e)}`);
    }
  }

  /** Worn entry bar for the room's join effect — from the server, never from the joiner's chat message. */
  private entryBarFields(user: UserLite) {
    return wornEntryBarFields(user, svipLevelOf(user.svip));
  }

  private async serializeRoom(
    room: {
      id: string;
      displayId: string;
      title: string;
      ownerId: bigint;
      hostId: bigint | null;
      coHostId: bigint | null;
      actingHostId?: bigint | null;
      agoraChannelName: string;
      maxSeats: number;
      isLive: boolean;
      isPermanent: boolean;
      isPrivate?: boolean;
      seatMode?: string;
      coverImageUrl: string | null;
      description: string | null;
      tags: Prisma.JsonValue;
      settings: Prisma.JsonValue;
      countryCode: string | null;
      allowedCountry: string | null;
      allowedGender: string | null;
      minAge: number | null;
      maxAge: number | null;
      owner?: UserLite | null;
      host?: UserLite | null;
      coHost?: UserLite | null;
      theme?: { id: bigint; name: string; imageUrl: string | null } | null;
      _count?: { members: number };
    },
    globalVideoEnabled = true,
    agencyMeta: AgencyRoomMeta = { agency_linked: false, agency_cashback: null },
    rocketSummary?: RocketListSummary | null,
  ) {
    const rawSettings = (room.settings as Record<string, unknown>) ?? {};
    const allowVideo = globalVideoEnabled && rawSettings.audio_only !== true;
    const cover = room.coverImageUrl;
    const adminIds = await this.staffAdminIds(room.id);
    const isPrivate = room.isPrivate === true;
    const seatMode =
      (room.seatMode ||
        (typeof rawSettings.seat_mode === 'string'
          ? rawSettings.seat_mode
          : SEAT_MODE_REQUEST)
      ).toLowerCase() === SEAT_MODE_DIRECT
        ? SEAT_MODE_DIRECT
        : SEAT_MODE_REQUEST;

    return {
      id: room.id,
      display_id: room.displayId,
      title: room.title,
      owner_id: Number(room.ownerId),
      host_id: room.hostId ? Number(room.hostId) : null,
      co_host_id: room.coHostId ? Number(room.coHostId) : null,
      acting_host_id: room.actingHostId ? Number(room.actingHostId) : null,
      admin_ids: adminIds,
      admin_limit: STAFF_ADMIN_LIMIT,
      agora_channel_name: room.agoraChannelName,
      max_seats: room.maxSeats,
      is_live: room.isLive,
      is_permanent: room.isPermanent,
      is_private: isPrivate,
      requires_password: isPrivate,
      seat_mode: seatMode,
      cover_image_url: cover,
      image: cover,
      image_url: cover,
      cover,
      thumbnail: cover,
      room_image: cover,
      description: room.description,
      tags: room.tags ?? [],
      settings: {
        allow_video: allowVideo,
        audio_only: rawSettings.audio_only === true,
        allow_gifts: true,
        allow_games: rawSettings.allow_games !== false,
        private: isPrivate,
        seat_mode: seatMode,
      },
      country_code: room.countryCode,
      allowed_country: room.allowedCountry,
      allowed_gender: room.allowedGender,
      min_age: room.minAge,
      max_age: room.maxAge,
      members_count: room._count?.members ?? 0,
      agency_linked: agencyMeta.agency_linked,
      agency_cashback: agencyMeta.agency_cashback,
      gift_animation: {
        big_threshold_coins: 5000,
        banner_duration_small_ms: 3000,
        banner_duration_big_ms: 6000,
        banner_duration_coin_divisor: 0,
        banner_duration_min_ms: 1500,
        banner_duration_max_ms: 6000,
      },
      owner: room.owner ? this.serializeUserLite(room.owner) : null,
      host: room.host ? this.serializeUserLite(room.host) : null,
      co_host: room.coHost ? this.serializeUserLite(room.coHost) : null,
      theme: room.theme
        ? {
            id: Number(room.theme.id),
            name: room.theme.name,
            image_url: room.theme.imageUrl,
          }
        : null,
      rocket_progress_coins: rocketSummary?.rocket_progress_coins ?? 0,
      rocket_threshold_coins: rocketSummary?.rocket_threshold_coins ?? 0,
      rocket_progress_percent: rocketSummary?.rocket_progress_percent ?? 0,
      rocket_near_launch: rocketSummary?.rocket_near_launch === true,
      rocket_launching: rocketSummary?.rocket_launching === true,
      rocket_level: rocketSummary?.rocket_level ?? 0,
      rocket_level_name: rocketSummary?.rocket_level_name ?? null,
      rocket_theme_color: rocketSummary?.rocket_theme_color ?? null,
    };
  }
}
