import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../common/prisma/prisma.service';
import { presentFrameMedia } from '../../common/utils/catalog-media';
import { LedgerService, REWARD_ONLY_FRAME_CATEGORIES } from '../wallet/ledger.service';
import { svipLevelOf } from '../svip/svip-chrome';
import { buildRoleBadge } from '../user/user.serializer';
import { periodKey } from '../relationship/relationship-period';
import { eligibleFrames, type FrameSource } from './frame-eligibility';
import {
  canWearEntryBar,
  ENTRY_BAR_FOREVER,
  ENTRY_BAR_ORDER,
  entryBarMedia,
  entryBarOffer,
  entryBarSettings,
} from './entry-bar.rules';
import {
  bandForXp,
  ensureLaravelLevelBands,
} from './level-bands';

const REWARD_ONLY = new Set(REWARD_ONLY_FRAME_CATEGORIES);
const SWEEP_BATCH = 2000;
/** Free frame a user gets when the frame they wore is no longer allowed for them. */
const FALLBACK_FRAME_SLUG = 'free_silver_glow';

@Injectable()
export class GamificationService {
  private readonly logger = new Logger(GamificationService.name);
  private sweepOffset = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
  ) {}

  async ensureDefaultLevels() {
    await ensureLaravelLevelBands(this.prisma);
  }

  levelPayload(
    user: {
      level: number;
      xp: number | bigint;
    },
    levelRow?: {
      minXp: number | bigint;
      maxXp: number | bigint;
      label: string | null;
      badgeUrl: string | null;
      iconUrl: string | null;
      level?: number;
    } | null,
    levelUp = false,
  ) {
    const userXp = Number(user.xp);
    const band = bandForXp(
      userXp,
      levelRow
        ? [
            {
              level: levelRow.level ?? user.level,
              minXp: levelRow.minXp,
              maxXp: levelRow.maxXp,
              label: levelRow.label,
            },
          ]
        : [],
    );
    return {
      level: band.level,
      current_level: band.level,
      xp: userXp,
      exp: userXp,
      current_xp: userXp,
      xp_progress_pct: band.xpProgressPct,
      level_min_xp: band.minXp,
      level_max_xp: band.maxXp,
      level_up: levelUp,
      label: levelRow?.label ?? band.label,
      level_label: levelRow?.label ?? band.label,
      badge_url: levelRow?.badgeUrl ?? null,
      icon_url: levelRow?.iconUrl ?? null,
    };
  }

  async getLevel(userId: bigint) {
    await this.ensureDefaultLevels();
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
    });
    const row = await this.prisma.level.findFirst({
      where: { minXp: { lte: user.xp }, maxXp: { gte: user.xp } },
      orderBy: { level: 'desc' },
    });
    return this.levelPayload(user, row);
  }

  async catalog(userId: bigint) {
    await this.ensureDefaultLevels();
    const levels = await this.prisma.level.findMany({
      orderBy: { level: 'asc' },
    });
    const current = await this.getLevel(userId);
    return {
      levels: levels.map((l) => ({
        level: l.level,
        min_xp: l.minXp,
        max_xp: l.maxXp,
        label: l.label,
        badge_url: l.badgeUrl,
        icon_url: l.iconUrl,
      })),
      current,
    };
  }

  async addXp(userId: bigint, amount: number) {
    if (!Number.isFinite(amount) || amount < 1 || amount > 10000) {
      throw new BadRequestException({
        success: false,
        error: {
          code: 'INVALID_AMOUNT',
          message: 'amount must be between 1 and 10000',
        },
      });
    }
    await this.ensureDefaultLevels();

    return this.prisma.$transaction(async (tx) => {
      const locked = await this.ledger.lockUser(tx, userId);
      if (!locked) throw new NotFoundException('User not found');
      const newXp = Number(locked.xp) + Math.floor(amount);
      const levelRow = await tx.level.findFirst({
        where: { minXp: { lte: newXp }, maxXp: { gte: newXp } },
        orderBy: { level: 'desc' },
      });
      const newLevel = levelRow?.level ?? locked.level;
      const levelUp = newLevel > locked.level;

      await tx.user.update({
        where: { id: userId },
        data: { xp: newXp, exp: newXp, level: newLevel },
      });

      if (levelUp) {
        await this.ledger.unlockLevelFrames(tx, userId, newLevel);
      }

      return this.levelPayload(
        { level: newLevel, xp: newXp },
        levelRow,
        levelUp,
      );
    });
  }

  private frameOwned(row?: { expiresAt: Date | null } | null) {
    if (!row) return false;
    if (!row.expiresAt) return true;
    return row.expiresAt.getTime() > Date.now();
  }

  async frames(userId: bigint) {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
    });
    await this.ledger.unlockLevelFrames(this.prisma, userId, user.level);
    let all = await this.prisma.frame.findMany({
      where: { isActive: true },
      orderBy: [{ levelRequired: 'asc' }, { id: 'asc' }],
    });
    const eligible = await this.eligibility(user, all);
    const selectedFrameId = await this.clearIfIneligible(user, eligible);
    // Shop shows sellable frames; role / CP / BCP / reward frames appear only for users who can wear them.
    all = all.filter(
      (f) =>
        eligible.has(f.id.toString()) ||
        (f.category !== 'role' &&
          f.category?.toUpperCase() !== 'RELATIONSHIP' &&
          !REWARD_ONLY.has(f.category ?? '')),
    );

    if (all.length === 0) {
      const defaultFrames = [
        { name: 'Cosmic Wings', slug: 'cosmic_galaxy_wings_cutout', coinCost: 1500, levelRequired: 1, category: 'avatar' },
        { name: 'Royal Gold Crest', slug: 'royal_gold_crest_gemini_cutout', coinCost: 1200, levelRequired: 2, category: 'avatar' },
        { name: 'Flame Phoenix', slug: 'flame_phoenix_wreath_cutout', coinCost: 1500, levelRequired: 3, category: 'avatar' },
        { name: 'Golden Twin Dragons', slug: 'golden_twin_dragons_cutout', coinCost: 2000, levelRequired: 4, category: 'avatar' },
        { name: 'Mythic Griffin', slug: 'mythic_griffin_purple_cutout', coinCost: 1500, levelRequired: 5, category: 'avatar' },
        { name: 'Sapphire Ice Wings', slug: 'sapphire_ice_wings_cutout', coinCost: 1000, levelRequired: 6, category: 'avatar' },
        { name: 'Dragon Slayer', slug: 'dragon_slayer_crest_cutout', coinCost: 1000, levelRequired: 7, category: 'avatar' },
        { name: 'Holy Angel Wings', slug: 'angel_wings_holy_cutout', coinCost: 1200, levelRequired: 8, category: 'avatar' },
        { name: 'Fire Dragon', slug: 'fire_dragon_ouroboros_cutout', coinCost: 1000, levelRequired: 9, category: 'avatar' },
        { name: 'Glacial Dragon', slug: 'ice_glacial_dragon_cutout', coinCost: 1000, levelRequired: 10, category: 'avatar' },
        { name: 'Emerald Jade Dragon', slug: 'emerald_jade_dragon_cutout', coinCost: 1000, levelRequired: 11, category: 'avatar' },
        { name: 'Demon Knight', slug: 'skull_demon_knight_cutout', coinCost: 900, levelRequired: 12, category: 'avatar' },
        { name: 'Peacock Cobra', slug: 'peacock_cobra_crest_cutout', coinCost: 1200, levelRequired: 13, category: 'avatar' },
        { name: 'Peacock CEO', slug: 'peacock_ceo_text_cutout', coinCost: 1500, levelRequired: 14, category: 'avatar' },
        { name: 'Amethyst Crown', slug: 'violet_amethyst_crown_cutout', coinCost: 600, levelRequired: 15, category: 'avatar' },
        { name: 'Royal Laurel', slug: 'emerald_royal_laurel_cutout', coinCost: 600, levelRequired: 16, category: 'avatar' },
        { name: 'Celestial Saturn', slug: 'celestial_saturn_ring_cutout', coinCost: 750, levelRequired: 17, category: 'avatar' },
        { name: 'Neon Devil', slug: 'neon_devil_horns_tail_cutout', coinCost: 700, levelRequired: 18, category: 'avatar' },
        { name: 'Gold Mic', slug: 'host_gold_mic_cutout', coinCost: 800, levelRequired: 19, category: 'avatar' },
        { name: 'Kawaii Cat Paw', slug: 'kawaii_cat_paw_cutout', coinCost: 400, levelRequired: 20, category: 'avatar' },
        { name: 'RGB Headset', slug: 'gamer_rgb_headset_cutout', coinCost: 500, levelRequired: 21, category: 'avatar' },
        { name: 'Sakura Blossom', slug: 'pink_sakura_blossom_cutout', coinCost: 450, levelRequired: 22, category: 'avatar' },
      ];
      await this.prisma.frame.createMany({
        data: defaultFrames.map((f) => ({
          name: f.name,
          slug: f.slug,
          coinCost: f.coinCost,
          levelRequired: f.levelRequired,
          category: f.category,
          animationKey: f.slug,
          imageUrl: f.slug,
        })),
        skipDuplicates: true,
      });
      all = await this.prisma.frame.findMany({
        where: { isActive: true },
        orderBy: [{ levelRequired: 'asc' }, { id: 'asc' }],
      });
    }

    const unlocked = await this.prisma.userUnlockedFrame.findMany({
      where: { userId },
    });
    const unlockById = new Map(
      unlocked.map((u) => [u.frameId.toString(), u]),
    );

    const masterAssets = [
      'cosmic_galaxy_wings_cutout',
      'royal_gold_crest_gemini_cutout',
      'flame_phoenix_wreath_cutout',
      'golden_twin_dragons_cutout',
      'mythic_griffin_purple_cutout',
      'sapphire_ice_wings_cutout',
      'dragon_slayer_crest_cutout',
      'angel_wings_holy_cutout',
      'fire_dragon_ouroboros_cutout',
      'ice_glacial_dragon_cutout',
      'emerald_jade_dragon_cutout',
      'skull_demon_knight_cutout',
      'peacock_cobra_crest_cutout',
      'peacock_ceo_text_cutout',
      'violet_amethyst_crown_cutout',
      'emerald_royal_laurel_cutout',
      'celestial_saturn_ring_cutout',
      'neon_devil_horns_tail_cutout',
      'host_gold_mic_cutout',
      'kawaii_cat_paw_cutout',
      'gamer_rgb_headset_cutout',
      'pink_sakura_blossom_cutout',
    ];

    const mapFrame = (f: (typeof all)[0], idx: number) => {
      const fallbackAsset = masterAssets[idx % masterAssets.length];
      const assetKey = f.animationKey || f.slug || fallbackAsset;
      const media = presentFrameMedia(f.imageUrl, f.animationUrl, f.compositeMode);
      const displayUrl = media.loop
        ? media.preview_url
        : media.preview_url || assetKey;
      const animationUrl = media.loop ? media.animation_url : displayUrl;
      const row = unlockById.get(f.id.toString());
      const owned = eligible.has(f.id.toString());
      return {
        id: Number(f.id),
        name: f.name,
        slug: f.slug || assetKey,
        category: f.category,
        level_required: f.levelRequired,
        coin_cost: f.coinCost ?? 0,
        price_coins: f.coinCost ?? 0,
        is_premium: f.isPremium,
        image_url: displayUrl,
        animation_key: assetKey,
        animation_url: animationUrl,
        animation_url_lite: media.loop
          ? media.animation_url_lite
          : displayUrl,
        preview_url: media.preview_url || displayUrl,
        media_type: media.media_type,
        loop: media.loop,
        composite: media.composite,
        owned,
        unlocked: owned,
        unlock_type: row?.unlockType ?? null,
        unlocked_at: row?.unlockedAt?.toISOString() ?? null,
        expires_at: owned ? (row?.expiresAt?.toISOString() ?? null) : null,
        duration_days: row?.durationDays ?? null,
        coins_paid: row?.coinsPaid ?? 0,
        is_selected: selectedFrameId === f.id,
        source: eligible.get(f.id.toString()) ?? null,
      };
    };

    return {
      selected_frame: (() => {
        if (!selectedFrameId) return null;
        const fIdx = all.findIndex((x) => x.id === selectedFrameId);
        return fIdx >= 0 ? mapFrame(all[fIdx], fIdx) : null;
      })(),
      unlocked_frames: all
        .filter((f) => eligible.has(f.id.toString()))
        .map(mapFrame),
      available_frames: all.map(mapFrame),
      frames: all.map(mapFrame),
    };
  }

  /** Equip any frame the user can wear now (paid, free, reward, support, role, CP/BCP). */
  async selectFrame(userId: bigint, frameId: bigint) {
    await this.equip(userId, frameId);
    return this.frames(userId);
  }

  private async equip(userId: bigint, frameId: bigint) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const frame = await this.prisma.frame.findFirst({ where: { id: frameId, isActive: true } });
    if (!frame) {
      throw new NotFoundException({
        success: false,
        error: { code: 'FRAME_NOT_FOUND', message: 'Frame not found' },
      });
    }
    const eligible = await this.eligibility(user);
    if (!eligible.has(frameId.toString())) {
      throw new BadRequestException({
        success: false,
        error: { code: 'LOCKED', message: 'You have not unlocked this frame' },
      });
    }
    // selectedRoleFrameId mirrors the equipped frame only when it is a role frame, so
    // every payload (and older apps) shows exactly the one frame the user picked.
    await this.prisma.user.update({
      where: { id: userId },
      data: { selectedFrameId: frameId, selectedRoleFrameId: frame.category === 'role' ? frameId : null },
    });
  }

  /** Frames this user can wear right now, keyed by frame id. */
  private async eligibility(
    user: { id: bigint; role: string; staffBadgeType: string | null; isStarAccount: boolean },
    activeFrames?: Array<{ id: bigint; category: string | null; slug: string | null; animationKey: string | null }>,
  ): Promise<Map<string, FrameSource>> {
    const [frames, unlocks, rels] = await Promise.all([
      activeFrames ??
        this.prisma.frame.findMany({
          where: { isActive: true },
          select: { id: true, category: true, slug: true, animationKey: true },
        }),
      this.prisma.userUnlockedFrame.findMany({
        where: { userId: user.id },
        select: { frameId: true, expiresAt: true, coinsPaid: true, unlockType: true },
      }),
      this.prisma.userRelationship.findMany({
        where: {
          status: 'active',
          OR: [{ userLowId: user.id }, { userHighId: user.id }],
          relationshipType: { code: { in: ['cp', 'bcp'] } },
        },
        select: { id: true, relationshipType: { select: { code: true } } },
      }),
    ]);
    const rank1 = rels.length
      ? new Set(
          (
            await this.prisma.relationshipPeriodScore.findMany({
              where: {
                relationshipId: { in: rels.map((r) => r.id) },
                periodType: 'all_time',
                periodKey: periodKey('all_time'),
                roomKey: '',
                rank: 1,
              },
              select: { relationshipId: true },
            })
          ).map((r) => r.relationshipId),
        )
      : new Set<string>();
    return eligibleFrames({
      frames,
      unlocks,
      role: user.role,
      staffBadgeType: user.staffBadgeType,
      isStarAccount: user.isStarAccount,
      relationships: rels.map((r) => ({ typeCode: r.relationshipType.code, isRank1: rank1.has(r.id) })),
    });
  }

  /** A worn frame the user lost (role removed, partner gone, expired…) falls back to no frame. */
  private async clearIfIneligible(
    user: { id: bigint; selectedFrameId: bigint | null },
    eligible: Map<string, FrameSource>,
  ): Promise<bigint | null> {
    if (!user.selectedFrameId || eligible.has(user.selectedFrameId.toString())) return user.selectedFrameId;
    const fallback = await this.prisma.frame.findFirst({
      where: { slug: FALLBACK_FRAME_SLUG, isActive: true },
      select: { id: true },
    });
    // Never "fall back" onto the very frame being removed.
    const next = fallback && fallback.id !== user.selectedFrameId ? fallback.id : null;
    await this.prisma.$transaction(async (tx) => {
      if (next) {
        await tx.userUnlockedFrame.upsert({
          where: { userId_frameId: { userId: user.id, frameId: next } },
          create: { userId: user.id, frameId: next, coinsPaid: 0, unlockType: 'level' },
          update: {},
        });
      }
      await tx.user.update({
        where: { id: user.id },
        data: { selectedFrameId: next, selectedRoleFrameId: null },
      });
    });
    return next;
  }

  /**
   * Same fallback for everyone, so other people never see a frame its owner lost.
   * Bounded batch; users who open their frames list are fixed immediately anyway.
   */
  @Cron('*/10 * * * *')
  async sweepEquippedFrames() {
    try {
      const frames = await this.prisma.frame.findMany({
        where: { isActive: true },
        select: { id: true, category: true, slug: true, animationKey: true },
      });
      const worn = await this.prisma.user.findMany({
        where: { selectedFrameId: { not: null } },
        select: { id: true, role: true, staffBadgeType: true, isStarAccount: true, selectedFrameId: true },
        orderBy: { id: 'asc' },
        take: SWEEP_BATCH,
        skip: this.sweepOffset,
      });
      this.sweepOffset = worn.length < SWEEP_BATCH ? 0 : this.sweepOffset + SWEEP_BATCH;
      for (const u of worn) {
        await this.clearIfIneligible(u, await this.eligibility(u, frames));
      }
    } catch (e) {
      this.logger.warn(`equipped frame sweep failed: ${(e as Error).message}`);
    }
  }

  async purchaseFrame(userId: bigint, frameId: bigint, days?: number) {
    const frame = await this.prisma.frame.findFirst({
      where: { id: frameId, isActive: true },
    });
    if (!frame) {
      throw new NotFoundException({
        success: false,
        error: { code: 'FRAME_NOT_FOUND', message: 'Frame not found' },
      });
    }
    if (
      REWARD_ONLY.has(frame.category ?? '') ||
      frame.category === 'role' ||
      frame.category?.toUpperCase() === 'RELATIONSHIP'
    ) {
      throw new BadRequestException({
        success: false,
        error: { code: 'REWARD_ONLY_FRAME', message: 'This frame can only be won, not bought' },
      });
    }
    const durationDays =
      days !== undefined && Number.isFinite(days) ? Math.max(0, Math.floor(days)) : 0;
    const permanent = durationDays <= 0;
    const cost = frame.coinCost ?? 0;

    const purchase = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`frame_purchase_${userId}_${frameId}`}))`;
      const already = await tx.userUnlockedFrame.findUnique({
        where: { userId_frameId: { userId, frameId } },
      });
      const stillOwned = this.frameOwned(already);
      if (stillOwned && !already?.expiresAt) {
        return {
          coins_paid: 0,
          already_owned: true,
          expires_at: null as string | null,
          duration_days: already?.durationDays ?? null,
          balances: null as { coins: number; gems?: number } | null,
        };
      }
      const base =
        stillOwned && already?.expiresAt && already.expiresAt.getTime() > Date.now()
          ? already.expiresAt
          : new Date();
      const expiresAt = permanent
        ? null
        : new Date(base.getTime() + durationDays * 86400000);
      const expiryKey = already?.expiresAt?.toISOString() ?? 'none';
      const referenceId = `frame_${userId}_${frameId}_${durationDays}_${expiryKey}`;

      if (cost <= 0) {
        await tx.userUnlockedFrame.upsert({
          where: { userId_frameId: { userId, frameId } },
          create: {
            userId,
            frameId,
            coinsPaid: 0,
            expiresAt,
            durationDays: permanent ? null : durationDays,
            unlockType: 'level',
          },
          update: {
            expiresAt,
            durationDays: permanent ? null : durationDays,
            unlockType: 'level',
          },
        });
        return {
          coins_paid: 0,
          already_owned: false,
          expires_at: expiresAt?.toISOString() ?? null,
          duration_days: permanent ? null : durationDays,
          balances: null,
        };
      }

      const locked = await this.ledger.lockUser(tx, userId);
      try {
        const { after, replayed } = await this.ledger.debitCoins(
          tx,
          userId,
          cost,
          'FRAME',
          `Frame: ${frame.name}`,
          referenceId,
          locked,
          {
            source: 'store',
            currency: 'coins',
            frame_id: Number(frameId),
            days: durationDays,
          },
          'store',
        );
        if (replayed) {
          return {
            coins_paid: 0,
            already_owned: true,
            expires_at: already?.expiresAt?.toISOString() ?? null,
            duration_days: already?.durationDays ?? null,
            balances: { coins: Number(after) },
          };
        }
        await tx.userUnlockedFrame.upsert({
          where: { userId_frameId: { userId, frameId } },
          create: {
            userId,
            frameId,
            coinsPaid: cost,
            expiresAt,
            durationDays: permanent ? null : durationDays,
            unlockType: 'purchase',
          },
          update: {
            coinsPaid: cost,
            expiresAt,
            durationDays: permanent ? null : durationDays,
            unlockType: 'purchase',
          },
        });
        const fresh = await tx.user.findUniqueOrThrow({ where: { id: userId } });
        return {
          coins_paid: cost,
          already_owned: false,
          expires_at: expiresAt?.toISOString() ?? null,
          duration_days: permanent ? null : durationDays,
          balances: { coins: Number(after), gems: Number(fresh.gems) },
        };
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
    });

    return {
      ...(await this.frames(userId)),
      ...purchase,
      owned: true,
      unlocked: true,
    };
  }

  private async entryBarConfig() {
    const row = await this.prisma.adminSetting.findUnique({
      where: { id: 1 },
      select: { extraSettings: true },
    });
    return entryBarSettings(row?.extraSettings);
  }

  async entryBars(userId: bigint) {
    const [user, owned, settings] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({
        where: { id: userId },
        include: { svip: true },
      }),
      this.prisma.userEntryBar.findMany({ where: { userId } }),
      this.entryBarConfig(),
    ]);
    const until = new Map(owned.map((o) => [o.entryBarId, o.expiresAt]));
    // Cheap renew only for a bar the user paid for, not one a recharge reward gave free.
    const paid = new Set(owned.filter((o) => o.coinsPaid > 0n).map((o) => o.entryBarId));
    const now = new Date();
    const bars = await this.prisma.entryBar.findMany({
      where: { isActive: true },
      orderBy: [{ svipLevel: 'asc' }, { levelRequired: 'asc' }, ...ENTRY_BAR_ORDER],
    });
    const items = bars.map((b) => {
      const media = entryBarMedia(b);
      const paidUntil = until.get(b.id) ?? null;
      const offer = entryBarOffer(b, user.level, paid.has(b.id) ? paidUntil : null, settings, now);
      return {
        ...media,
        // Older apps show `image_url` only; keep the poster there.
        image_url: media.image_url ?? b.imageUrl,
        level_required: b.levelRequired,
        svip_level_required: b.svipLevel,
        unlocked: canWearEntryBar(
          b,
          { level: user.level, svipLevel: svipLevelOf(user.svip), paidUntil },
          now,
        ),
        is_selected: user.selectedEntryBarId === b.id,
        coin_cost: Number(b.coinCost),
        // A bar given for good (recharge level) has no end to show.
        owned_until: paidUntil && paidUntil < ENTRY_BAR_FOREVER ? paidUntil.toISOString() : null,
        // What the Buy / Renew button does now and what it costs; null = nothing to buy.
        purchase:
          offer.action === null
            ? null
            : {
                action: offer.action,
                price: Number(offer.price),
                days: settings.periodDays,
              },
      };
    });
    return {
      items,
      entry_bars: items,
      selected_id: user.selectedEntryBarId
        ? Number(user.selectedEntryBarId)
        : null,
      selected_entry_bar_id: user.selectedEntryBarId
        ? Number(user.selectedEntryBarId)
        : null,
    };
  }

  async selectEntryBar(userId: bigint, entryBarId: bigint) {
    const bar = await this.prisma.entryBar.findFirst({
      where: { id: entryBarId, isActive: true },
    });
    if (!bar) {
      throw new NotFoundException({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Entry bar not found' },
      });
    }
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      include: { svip: true },
    });
    const owned = await this.prisma.userEntryBar.findUnique({
      where: { userId_entryBarId: { userId, entryBarId } },
    });
    const paidUntil = owned?.expiresAt ?? null;
    const svipLevel = svipLevelOf(user.svip);
    if (!canWearEntryBar(bar, { level: user.level, svipLevel, paidUntil })) {
      throw new BadRequestException({
        success: false,
        error:
          bar.svipLevel > 0
            ? { code: 'SVIP_REQUIRED', message: `Requires SVIP ${bar.svipLevel}` }
            : bar.coinCost > 0n
              ? {
                  code: 'PURCHASE_REQUIRED',
                  message: `Buy this bar or reach level ${bar.levelRequired}`,
                }
              : { code: 'LEVEL_REQUIRED', message: `Requires level ${bar.levelRequired}` },
      });
    }
    // Only a bought bar can run out; level / SVIP bars carry no expiry.
    const bought = bar.svipLevel === 0 && user.level < bar.levelRequired;
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        selectedEntryBarId: entryBarId,
        selectedEntryBarPaidUntil: bought ? paidUntil : null,
      },
    });
    return this.entryBars(userId);
  }

  /**
   * Buy a level entry bar for the period, or renew it (cheaper, adds a period to the current end).
   * `expect` is what the app showed on the button; if the state moved on (double tap, already renewed)
   * nothing is charged.
   */
  async purchaseEntryBar(userId: bigint, entryBarId: bigint, expect?: string) {
    const bar = await this.prisma.entryBar.findFirst({
      where: { id: entryBarId, isActive: true },
    });
    if (!bar) {
      throw new NotFoundException({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Entry bar not found' },
      });
    }
    const settings = await this.entryBarConfig();
    await this.prisma.$transaction(async (tx) => {
      const locked = await this.ledger.lockUser(tx, userId);
      if (!locked) {
        throw new NotFoundException({
          success: false,
          error: { code: 'NOT_FOUND', message: 'User not found' },
        });
      }
      const user = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: { level: true, selectedEntryBarId: true },
      });
      const owned = await tx.userEntryBar.findUnique({
        where: { userId_entryBarId: { userId, entryBarId } },
      });
      const now = new Date();
      const paid = owned && owned.coinsPaid > 0n ? owned.expiresAt : null;
      const offer = entryBarOffer(bar, user.level, paid, settings, now);
      if (offer.action === null) {
        throw new BadRequestException({
          success: false,
          error: {
            code: 'NOT_FOR_SALE',
            message: 'This entry bar cannot be bought (your level unlocks it, or it is not for sale)',
          },
        });
      }
      if (expect && expect !== offer.action) {
        throw new BadRequestException({
          success: false,
          error: { code: 'STATE_CHANGED', message: 'This entry bar changed, please check and try again' },
        });
      }
      // Free days from a recharge reward still running: the bought period starts after them.
      if (offer.action === 'buy' && owned && owned.expiresAt > now) {
        offer.newExpiry = new Date(owned.expiresAt.getTime() + settings.periodDays * 86_400_000);
      }
      // The counter makes every buy / renew its own ledger reference (a replay never charges twice).
      const referenceId = `entry_bar:${bar.id}:${owned ? owned.renewCount + 1 : 0}`;
      let replayed = false;
      if (offer.price > 0n) {
        try {
          ({ replayed } = await this.ledger.debitCoins(
            tx,
            userId,
            offer.price,
            'ENTRY_BAR',
            `Entry bar: ${bar.name} (${offer.action})`,
            referenceId,
            locked,
            {
              source: 'entry_bar',
              currency: 'coins',
              entry_bar_id: Number(bar.id),
              action: offer.action,
              days: settings.periodDays,
            },
            // No XP source: paying for a bar must not level you up past the level that unlocks it for good.
          ));
        } catch (e) {
          if ((e as { code?: string }).code === 'INSUFFICIENT_BALANCE') {
            throw new BadRequestException({
              success: false,
              error: { code: 'INSUFFICIENT_BALANCE', message: 'Insufficient coin balance' },
            });
          }
          throw e;
        }
      }
      if (replayed) return;
      await tx.userEntryBar.upsert({
        where: { userId_entryBarId: { userId, entryBarId } },
        create: {
          userId,
          entryBarId,
          expiresAt: offer.newExpiry,
          coinsPaid: offer.price,
          renewCount: 0,
        },
        update: {
          expiresAt: offer.newExpiry,
          coinsPaid: { increment: offer.price },
          renewCount: { increment: 1 },
        },
      });
      if (user.selectedEntryBarId === entryBarId) {
        await tx.user.update({
          where: { id: userId },
          data: { selectedEntryBarPaidUntil: offer.newExpiry },
        });
      }
    });
    return this.entryBars(userId);
  }

  async profileDetails(userId: bigint) {
    const level = await this.getLevel(userId);
    const frames = await this.frames(userId);
    return {
      ...level,
      selected_frame: frames.selected_frame,
      unlocked_frames: frames.unlocked_frames,
      available_frames: frames.available_frames,
    };
  }

  /** Tuned frames only; the app matches by URL path so no other payload has to carry fit. */
  async frameFit() {
    const rows = await this.prisma.frame.findMany({
      where: { OR: [{ avatarScale: { not: null } }, { avatarOffsetY: { not: null } }] },
      select: { imageUrl: true, animationUrl: true, compositeMode: true, avatarScale: true, avatarOffsetY: true },
    });
    return {
      frames: rows.map((f) => {
        const media = presentFrameMedia(f.imageUrl, f.animationUrl, f.compositeMode);
        const urls = [f.imageUrl, f.animationUrl, media.image_url, media.animation_url, media.animation_url_lite];
        return {
          urls: [...new Set(urls.filter((u): u is string => !!u))],
          avatar_scale: f.avatarScale,
          avatar_offset_y: f.avatarOffsetY,
        };
      }),
    };
  }

  async roleFramesCatalog() {
    let roleFrames = await this.prisma.frame.findMany({
      where: { category: 'role', isActive: true },
      orderBy: { id: 'asc' },
    });

    if (roleFrames.length === 0) {
      await this.prisma.frame.createMany({
        data: [
          {
            name: 'Golden Twin Dragons',
            slug: 'golden_twin_dragons',
            category: 'role',
            animationKey: 'agency',
            levelRequired: 1,
            coinCost: 0,
            imageUrl: '/uploads/frames/golden_dragons.png',
          },
          {
            name: 'Sapphire Ice Wings',
            slug: 'sapphire_ice_wings',
            category: 'role',
            animationKey: 'coin_seller',
            levelRequired: 1,
            coinCost: 0,
            imageUrl: '/uploads/frames/ice_wings.png',
          },
          {
            name: 'Emerald Royal Laurel',
            slug: 'emerald_royal_laurel',
            category: 'role',
            animationKey: 'admin',
            levelRequired: 1,
            coinCost: 0,
            imageUrl: '/uploads/frames/royal_laurel.png',
          },
          {
            name: 'Royal Peacock (CEO)',
            slug: 'peacock_ceo_text',
            category: 'role',
            animationKey: 'superadmin',
            levelRequired: 1,
            coinCost: 0,
            imageUrl: '/uploads/frames/royal_peacock.png',
          },
        ],
        skipDuplicates: true,
      });

      roleFrames = await this.prisma.frame.findMany({
        where: { category: 'role', isActive: true },
        orderBy: { id: 'asc' },
      });
    }

    const defaultByKey = new Set<string>();
    const items = roleFrames.map((f) => {
      const media = presentFrameMedia(f.imageUrl, f.animationUrl, f.compositeMode);
      const preview = media.preview_url || media.image_url;
      const animation = media.animation_url || preview;
      const roleKey = f.animationKey || 'agency';
      const isDefault = !defaultByKey.has(roleKey);
      if (isDefault) defaultByKey.add(roleKey);
      return {
        id: Number(f.id),
        role_key: roleKey,
        slug: f.slug,
        motion_type: 'hq',
        label: f.name,
        is_default: isDefault,
        animation_url: animation,
        animation_url_lite: media.animation_url_lite || preview,
        preview_url: preview,
        entry_image_url: preview,
        entry_animation_url: animation,
        media_type: media.media_type,
        loop: media.loop,
        composite: media.composite,
      };
    });

    return { role_frames: items };
  }

  async myRoleFrames(userId: bigint) {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
    });

    const catalog = await this.roleFramesCatalog();
    const eligibleIds = await this.eligibility(user);
    const eligible = catalog.role_frames.filter((f) => eligibleIds.get(String(f.id)) === 'role');

    const selectedId = user.selectedRoleFrameId
      ? Number(user.selectedRoleFrameId)
      : null;
    const selectedFrame = eligible.find((f) => f.id === selectedId) || null;

    const mapped = eligible.map((f) => ({
      ...f,
      owned: true,
      unlocked: true,
      selected: f.id === selectedId,
    }));

    const badge = buildRoleBadge(user, null);
    const roleBadge = badge
      ? { ...badge, frame: selectedFrame }
      : null;

    return {
      role_frames: mapped,
      selected_role_frame_id: selectedId,
      role_badge: roleBadge,
      role_frame_url: selectedFrame?.animation_url ?? null,
      role_frame_url_lite: selectedFrame?.animation_url_lite ?? null,
      role_frame_url_hq: selectedFrame?.animation_url ?? null,
      role_frame_media_type: selectedFrame?.media_type ?? null,
      role_frame_composite: selectedFrame?.composite ?? null,
    };
  }

  /** Older apps' role-frame picker: same one-frame equip as [selectFrame]. */
  async selectRoleFrame(
    userId: bigint,
    body: { role_frame_id?: number | string },
  ) {
    if (!body.role_frame_id) {
      throw new BadRequestException({
        success: false,
        error: { code: 'INVALID_FRAME', message: 'role_frame_id is required' },
      });
    }
    await this.equip(userId, BigInt(body.role_frame_id));
    return this.myRoleFrames(userId);
  }

  async upgradeRoadmap(userId: bigint) {
    await this.ensureDefaultLevels();
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
    });
    const allLevels = await this.prisma.level.findMany({
      orderBy: { level: 'asc' },
    });

    const userLevel = user.level;
    const userXp = Number(user.xp);
    const currentLevelRow = allLevels.find((l) => l.level === userLevel);
    const minXp = Number(currentLevelRow?.minXp ?? 0);
    const maxXp = Number(currentLevelRow?.maxXp ?? Math.max(userXp, 1));
    const span = Math.max(maxXp - minXp + 1, 1);
    const progressPct = Math.min(
      100,
      Math.max(0, ((userXp - minXp) / span) * 100),
    );

    const milestones = allLevels.slice(0, 30).map((l) => {
      const lMin = Number(l.minXp);
      const lMax = Number(l.maxXp);
      const xpNeeded = Math.max(0, lMin - userXp);
      return {
        level_id: l.level,
        min_xp: lMin,
        max_xp: lMax,
        total_xp_to_reach_level_start: lMin,
        xp_needed_from_current: xpNeeded,
        estimated_coins_needed: xpNeeded,
        is_current: l.level === userLevel,
        is_completed: l.level < userLevel,
        rewards: [
          {
            id: l.level,
            reward_type: 'badge',
            reward_id: l.level,
            reward_title: l.label || `Level ${l.level}`,
            reward_meta: {},
          },
        ],
      };
    });

    const xpSources = [
      {
        id: 1,
        key: 'gifting',
        title: 'Send Gifts',
        description:
          'Earn 1 XP for every coin spent on virtual gifts in party rooms',
        xp_per_unit: 1,
        coin_cost_per_unit: 1,
        is_active: true,
      },
      {
        id: 2,
        key: 'games',
        title: 'Play Casino Games',
        description:
          'Earn XP for every bet placed in Greedy Ferris Wheel and Lucky 77',
        xp_per_unit: 1,
        coin_cost_per_unit: 1,
        is_active: true,
      },
      {
        id: 3,
        key: 'party_room_host',
        title: 'Host Voice Rooms',
        description:
          'Host active party rooms and microphone speaking sessions',
        xp_per_unit: 50,
        coin_cost_per_unit: 0,
        is_active: true,
      },
    ];

    return {
      current: {
        level: userLevel,
        xp: userXp,
        level_min_xp: minXp,
        level_max_xp: maxXp,
        xp_progress_pct: Math.round(progressPct * 10) / 10,
      },
      milestones,
      xp_sources: xpSources,
      economy_meta: {
        coin_to_xp_ratio: 1.0,
        default_coin_estimation_mode: 'linear',
      },
      server_time: new Date().toISOString(),
    };
  }
}
