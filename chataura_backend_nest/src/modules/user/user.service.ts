import { REFERRAL_APPLY_DAYS, REFERRAL_REJECTIONS, referrerIsActive, withinReferralWindow, type ReferralCheck } from './referral.rules';
import { assertNotExplicit } from '../../common/av/nsfw';
import { recordVisit } from '../svip/svip-visits';
import { SVIP_STEALTH_LEVEL, svipLevelFor } from '../svip/svip-gates';
import { wornMedals } from '../medal/medal.rules';
import { achievementMedals } from '../medal/achievements';
import { svipLevelOf } from '../svip/svip-chrome';
import { rechargeLevelFor } from '../recharge-level/recharge-level.rules';
import { withUniqueDisplayId } from './display-id';
import { addReferralLink } from './referral-tree';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { existsSync, mkdirSync, promises as fsp } from 'fs';
import { toWebp } from '../media/compress-image';
import { basename, resolve } from 'path';
import { pipeline } from 'stream/promises';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { TestDevicesService } from './test-devices.service';
import { LedgerService } from '../wallet/ledger.service';
import {
  bandForXp,
  ensureLaravelLevelBands,
} from '../gamification/level-bands';
import {
  legacyBonusSection,
  resolveReferralMilestone,
  resolveReferralMilestones,
  resolveReferralRewards,
} from '../gamification/bonus-config.resolver';
import { profileForApi, publicUserForApi, userForApi } from './user.serializer';
import { selectedFrameClientFields } from '../../common/utils/catalog-media';
import { presenceFields } from '../../common/presence/online-status';

const PUBLIC_BASE =
  process.env.PUBLIC_BASE_URL?.replace(/\/$/, '') ?? 'http://localhost:3000';

@Injectable()
export class UserService {
  private readonly logger = new Logger(UserService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly testDevices: TestDevicesService,
    private readonly ledger: LedgerService,
  ) {}

  async invite(userId: bigint) {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
    });
    const totalInvited = await this.prisma.user.count({
      where: { invitedBy: userId },
    });
    const code = user.inviteCode ?? '';
    const { milestone, milestones, rewards } = await this.referralConfig();
    const claimed = await this.prisma.bonusClaim.findMany({
      where: { userId, referenceKey: { in: milestones.map((m) => m.key) } },
      select: { referenceKey: true },
    });
    return {
      invite_code: code,
      invite_link: `${PUBLIC_BASE}/invite/${code}`,
      // Old apps share this field, so it must be the working landing page (the API register URL is POST-only and 404s in a browser).
      referral_register_url: `${PUBLIC_BASE}/invite/${code}`,
      reward_rules: {
        signup_bonus: rewards.referee_coins,
        referrer_bonus: rewards.referrer_coins,
      },
      total_invited: totalInvited,
      total_earned_coins: await this.referralEarned(userId),
      // The app shows an "enter invite code" box while this is true (no inviter yet, account still new).
      can_add_code: user.invitedBy == null && withinReferralWindow(user.createdAt),
      add_code_days: REFERRAL_APPLY_DAYS,
      referral_milestone: {
        enabled: milestone.enabled,
        required_count: milestone.required_count,
        bonus_coins: milestone.coins,
        current_count: totalInvited,
      },
      // All invite tasks (5 / 10 / 15); old apps read only referral_milestone above.
      referral_milestones: milestones.map((m) => ({
        enabled: m.enabled,
        required_count: m.required_count,
        bonus_coins: m.coins,
        claimed: claimed.some((c) => c.referenceKey === m.key),
      })),
    };
  }

  private async referralConfig(
    client: Pick<Prisma.TransactionClient, 'adminSetting'> = this.prisma,
  ) {
    const settings = await client.adminSetting.findUnique({ where: { id: 1 } });
    const admin = (settings?.extraSettings as Record<string, unknown>) ?? {};
    const legacy = legacyBonusSection(settings?.bonusConfig, 'referral_milestone');
    const milestone = resolveReferralMilestone(
      {
        enabled: true,
        required_count: 5,
        coins: 100,
        ...legacy,
      } as { enabled: boolean; required_count: number; coins: number },
      admin,
    );
    return {
      milestone,
      milestones: resolveReferralMilestones(milestone, admin),
      rewards: resolveReferralRewards(admin),
    };
  }

  /** Coins this user actually received for invites (per-friend + milestone). */
  private async referralEarned(userId: bigint): Promise<number> {
    const agg = await this.prisma.coinTransaction.aggregate({
      where: { userId, type: { in: ['REFERRAL_REFERRER', 'REFERRAL_MILESTONE'] } },
      _sum: { coinAmount: true },
    });
    return Number(agg._sum.coinAmount ?? 0);
  }

  /** True unless an earlier normal account was made on one of this user's phones (unknown phone = false: no bonus). */
  async isFirstAccountOnDevice(userId: bigint): Promise<boolean> {
    const mine = await this.prisma.authDevice.findMany({ where: { userId }, select: { deviceId: true, firstSeenAt: true } });
    if (mine.length === 0) return false;
    for (const d of mine) {
      const earlier = await this.prisma.authDevice.count({
        where: { deviceId: d.deviceId, userId: { not: userId }, firstSeenAt: { lt: d.firstSeenAt }, user: { role: 'user' } },
      });
      if (earlier > 0) return false;
    }
    return true;
  }

  private async shareDevice(a: bigint, b: bigint): Promise<boolean> {
    const mine = await this.prisma.authDevice.findMany({ where: { userId: a }, select: { deviceId: true } });
    if (mine.length === 0) return false;
    const hit = await this.prisma.authDevice.count({
      where: { userId: b, deviceId: { in: mine.map((d) => d.deviceId) } },
    });
    return hit > 0;
  }

  /** Farming guard: only a phone's first account earns (never by inviting yourself), only while the account is new, and only from a live inviter. */
  async referralEligible(inviteeId: bigint, referrerId: bigint): Promise<boolean> {
    return (await this.referralCheck(inviteeId, referrerId)) === 'ok';
  }

  /** Why an invite would not pay: 'device' (not the phone's first account / same phone as the inviter), 'late' (account older than 7 days), 'referrer' (inviter deleted or suspended). */
  async referralCheck(
    inviteeId: bigint,
    referrerId: bigint,
    opts: { ignoreAge?: boolean } = {},
  ): Promise<ReferralCheck> {
    const pair = await this.prisma.user.findMany({
      where: { id: { in: [inviteeId, referrerId] } },
      select: { id: true, createdAt: true, deletedAt: true, accountStatus: true, isSuspended: true },
    });
    const invitee = pair.find((u) => u.id === inviteeId);
    const referrer = pair.find((u) => u.id === referrerId);
    if (!invitee || !referrer || !referrerIsActive(referrer)) return 'referrer';
    if (!opts.ignoreAge && !withinReferralWindow(invitee.createdAt)) return 'late';
    // Team test phones (admin panel list) skip the phone rules; the other rules still apply.
    if (await this.testDevices.userOnTestPhone(inviteeId)) return 'ok';
    if (await this.shareDevice(inviteeId, referrerId)) return 'same_phone';
    if (!(await this.isFirstAccountOnDevice(inviteeId))) return 'device';
    return 'ok';
  }

  /**
   * Pays both sides of a referral and the referrer's milestone. Call inside the
   * transaction that set invitee.invitedBy; every credit is keyed, so retries never double-pay.
   */
  async payReferral(tx: Prisma.TransactionClient, inviteeId: bigint, referrerId: bigint) {
    const { milestones, rewards } = await this.referralConfig(tx);
    const referee = rewards.referee_coins;
    const referrerAmt = rewards.referrer_coins;
    // Lock both rows in deterministic ascending ID order
    const userMap = await this.ledger.lockUsers(tx, [inviteeId, referrerId]);

    if (referee > 0) {
      await this.ledger.creditCoins(
        tx,
        inviteeId,
        referee,
        'REFERRAL_REFEREE',
        'Referral join bonus',
        `referral_join_${inviteeId}`,
        userMap.get(inviteeId.toString()),
        { source: 'referral', currency: 'coins', referrer_id: Number(referrerId) },
      );
    }

    if (referrerAmt > 0) {
      await this.ledger.creditCoins(
        tx,
        referrerId,
        referrerAmt,
        'REFERRAL_REFERRER',
        'Referral invite bonus',
        `ref_bonus_${inviteeId}`,
        userMap.get(referrerId.toString()),
        { source: 'referral', currency: 'coins', referee_id: Number(inviteeId) },
      );
    }

    // Cash card tree (10 levels above each user).
    await addReferralLink(tx, inviteeId, referrerId);

    const invited = await tx.user.count({ where: { invitedBy: referrerId } });
    // Each task (5 / 10 / 15 friends) pays once; a task turned on later pays at the next invite.
    for (const m of milestones) {
      if (!m.enabled || invited < m.required_count || m.coins <= 0) continue;
      const existing = await tx.bonusClaim.findFirst({
        where: { userId: referrerId, referenceKey: m.key },
      });
      if (existing) continue;
      await tx.bonusClaim.create({
        data: {
          userId: referrerId,
          kind: 'referral_milestone',
          coins: m.coins,
          referenceKey: m.key,
          meta: { source: 'referral', invited, required_count: m.required_count },
        },
      });
      // Fresh lock: the per-friend credit above already moved this balance.
      await this.ledger.creditCoins(
        tx,
        referrerId,
        m.coins,
        'REFERRAL_MILESTONE',
        `Referral milestone (${m.required_count} friends)`,
        m.key,
        null,
        { source: 'referral', currency: 'coins', invited, required_count: m.required_count },
      );
    }

    return { invitee_coins: referee, referrer_coins: referrerAmt };
  }

  /**
   * Code from the newest unclaimed APK download on this IP in the last 24 h. If different codes
   * downloaded from the same IP (shared Wi-Fi), nothing is returned: a wrong inviter is worse than none.
   */
  async matchInviteClick(ip: string) {
    const clicks = await this.prisma.inviteClick.findMany({
      where: { ip: ip.slice(0, 64), matchedAt: null, createdAt: { gte: new Date(Date.now() - 24 * 3600 * 1000) } },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    if (clicks.length === 0 || new Set(clicks.map((c) => c.code.toLowerCase())).size > 1) {
      return { success: true, data: { code: null } };
    }
    await this.prisma.inviteClick.updateMany({ where: { id: { in: clicks.map((c) => c.id) } }, data: { matchedAt: new Date() } });
    return { success: true, data: { code: clicks[0].code } };
  }

  async applyInvite(userId: bigint, rawCode: string) {
    const code = rawCode.trim();
    if (!code) {
      throw new BadRequestException({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Please enter an invite code.' },
      });
    }

    // Codes are lowercase hex; accept any casing (caps keyboards, copied text).
    const referrer = await this.prisma.user.findFirst({
      where: { inviteCode: { equals: code, mode: 'insensitive' } },
      select: { id: true },
    });
    if (!referrer) {
      throw new BadRequestException({
        success: false,
        error: { code: 'INVALID_CODE', message: 'This invite code was not found. Please check it and try again.' },
      });
    }
    if (referrer.id === userId) {
      throw new BadRequestException({
        success: false,
        error: {
          code: 'INVALID_CODE',
          message: 'You cannot use your own invite code.',
        },
      });
    }
    // Same guard as signup, so a code typed later can't be used to farm extra accounts.
    const check = await this.referralCheck(userId, referrer.id);
    if (check !== 'ok') {
      this.logger.warn(`Referral not applied: invitee ${userId} code "${code}" reason ${check}`);
      const e = REFERRAL_REJECTIONS[check];
      throw new BadRequestException({ success: false, error: { code: e.code, message: e.message } });
    }

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.user.updateMany({
        where: { id: userId, invitedBy: null },
        data: { invitedBy: referrer.id },
      });
      if (updated.count === 0) {
        throw new BadRequestException({
          success: false,
          error: {
            code: 'ALREADY_APPLIED',
            message: 'You have already added an invite code. Only one can be added.',
          },
        });
      }

      const paid = await this.payReferral(tx, userId, referrer.id);
      return {
        applied: true,
        invited_by: Number(referrer.id),
        invite_code: code,
        ...paid,
      };
    });
  }

  async availability(userId: bigint) {
    const member = await this.prisma.roomMember.findFirst({
      where: { userId, isActive: true, room: { isLive: true } },
    });
    const inRoom = !!member;
    return {
      is_busy: inRoom,
      is_in_room: inRoom,
      can_start_call: false,
      can_join_room: !inRoom,
      active_call_id: null,
      active_room_id: member?.roomId ?? null,
    };
  }

  async me(userId: bigint) {
    let user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      include: {
        selectedFrame: true,
        selectedRoleFrame: true,
        selectedEntryBar: true,
        svip: true,
      },
    });
    if (!user.displayId) {
      user = await withUniqueDisplayId(this.prisma, (displayId) => this.prisma.user.update({
        where: { id: userId },
        data: { displayId },
        include: {
          selectedFrame: true,
          selectedRoleFrame: true,
          selectedEntryBar: true,
          svip: true,
        },
      }));
    }
    const [counts, medals, rechargeLevel] = await Promise.all([
      this.countsFor(userId),
      wornMedals(this.prisma, userId),
      rechargeLevelFor(this.prisma, userId),
    ]);
    const achievements = await achievementMedals(this.prisma, userId, svipLevelOf(user.svip), rechargeLevel, user.level);
    return {
      ...userForApi(user, user.selectedFrame, user.selectedRoleFrame),
      ...counts,
      worn_medals: medals,
      achievement_medals: achievements,
    };
  }

  async profile(userId: bigint) {
    const bands = await ensureLaravelLevelBands(this.prisma);
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      include: { selectedFrame: true, selectedRoleFrame: true, svip: true },
    });
    const [counts, medals, rechargeLevel] = await Promise.all([
      this.rawCounts(userId),
      wornMedals(this.prisma, userId),
      rechargeLevelFor(this.prisma, userId),
    ]);
    const achievements = await achievementMedals(this.prisma, userId, svipLevelOf(user.svip), rechargeLevel, user.level);
    const band = bandForXp(Number(user.xp), bands);
    return { ...profileForApi(user, counts, band), worn_medals: medals, achievement_medals: achievements };
  }

  async updateMe(
    userId: bigint,
    body: { display_name?: string; avatar_url?: string; country?: string },
  ) {
    const user = await this.prisma.user.update({
      where: { id: userId },
      data: {
        ...(body.display_name !== undefined
          ? { displayName: body.display_name, name: body.display_name }
          : {}),
        ...(body.avatar_url !== undefined
          ? { avatarUrl: body.avatar_url }
          : {}),
        ...(body.country !== undefined ? { country: body.country } : {}),
      },
      include: { selectedFrame: true, selectedRoleFrame: true },
    });
    return userForApi(user, user.selectedFrame);
  }

  async saveAvatar(filename: string, stream: any): Promise<string | null> {
    try {
      const dir = resolve(process.cwd(), 'uploads');
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      const cleanBase = basename(filename || 'avatar.jpg').replace(
        /[^a-zA-Z0-9._-]/g,
        '_',
      );
      let safe = `avatar_${Date.now()}_${cleanBase}`;
      let dest = resolve(dir, safe);
      if (!dest.startsWith(dir)) return null;
      const chunks: Buffer[] = [];
      for await (const c of stream) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks);
      await assertNotExplicit(raw);
      const webp = await toWebp(raw);
      if (webp) {
        safe = `${safe.replace(/\.[^.]*$/, '')}.webp`;
        dest = resolve(dir, safe);
      }
      await fsp.writeFile(dest, webp ?? raw);
      return `${PUBLIC_BASE}/uploads/${safe}`;
    } catch (e) {
      if (e instanceof BadRequestException) throw e; // adult picture: tell the user
      return null;
    }
  }

  async updateProfile(
    userId: bigint,
    body?: {
      name?: string;
      country?: string;
      bio?: string;
      gender?: string;
      dob?: string;
      avatar_url?: string;
      show_online_status?: boolean | string;
      is_private?: boolean | string;
      audio_call_rate?: number | string;
      video_call_rate?: number | string;
    },
  ) {
    const b = body || {};
    const bool = (v: unknown) =>
      v === true || v === 'true' || v === '1' || v === 1;

    const existing = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { gender: true, dob: true },
    });
    const genderLocked = !!(existing.gender && existing.gender.trim());
    const dobLocked = existing.dob != null;

    let dobDate: Date | undefined;
    // Soft lock: ignore gender/dob once already set (first blank write still allowed).
    if (b.dob && !dobLocked) {
      const parsed = new Date(b.dob);
      if (!isNaN(parsed.getTime())) {
        dobDate = parsed;
      }
    }

    const user = await this.prisma.user.update({
      where: { id: userId },
      data: {
        ...(b.name !== undefined
          ? { name: b.name, displayName: b.name }
          : {}),
        ...(b.country !== undefined ? { country: b.country } : {}),
        ...(b.bio !== undefined ? { bio: b.bio } : {}),
        ...(b.gender !== undefined && !genderLocked
          ? { gender: b.gender }
          : {}),
        ...(dobDate !== undefined ? { dob: dobDate } : {}),
        ...(b.avatar_url !== undefined ? { avatarUrl: b.avatar_url } : {}),
        ...(b.show_online_status !== undefined
          ? { showOnlineStatus: bool(b.show_online_status) }
          : {}),
        ...(b.is_private !== undefined
          ? {
              isPrivate: bool(b.is_private),
              privateAccount: bool(b.is_private),
            }
          : {}),
        ...(b.audio_call_rate !== undefined
          ? { audioCallRate: Number(b.audio_call_rate) }
          : {}),
        ...(b.video_call_rate !== undefined
          ? { videoCallRate: Number(b.video_call_rate) }
          : {}),
      },
    });
    return this.profile(user.id);
  }

  async privacy(
    userId: bigint,
    body: {
      private_account?: boolean;
      is_private?: boolean;
      show_online_status?: boolean;
    },
  ) {
    const isPrivate = body.is_private ?? body.private_account;
    const user = await this.prisma.user.update({
      where: { id: userId },
      data: {
        ...(isPrivate !== undefined
          ? { isPrivate, privateAccount: isPrivate }
          : {}),
        ...(body.show_online_status !== undefined
          ? { showOnlineStatus: body.show_online_status }
          : {}),
      },
      include: { selectedFrame: true, selectedRoleFrame: true },
    });
    return userForApi(user, user.selectedFrame);
  }

  async notifications(
    userId: bigint,
    body: Record<string, boolean | undefined>,
  ) {
    void userId;
    void body;
    return {
      success: true,
      message: 'Notifications updated',
    };
  }

  async updateLanguage(userId: bigint, language: string) {
    const clean = String(language || 'en').trim().slice(0, 16);
    await this.prisma.user.update({
      where: { id: userId },
      data: { language: clean },
    });
    return {
      success: true,
      message: 'Language updated',
      language: clean,
    };
  }

  async privileges(viewerId: bigint, targetUserId: bigint) {
    void viewerId;
    const targetUser = await this.prisma.user.findUnique({
      where: { id: targetUserId },
    });
    if (!targetUser) {
      throw new NotFoundException({
        success: false,
        error: { code: 'USER_NOT_FOUND', message: 'User not found' },
      });
    }

    const userLevel = targetUser.level;
    const defaultPrivileges = [
      {
        title: 'VIP Badge',
        description:
          'Displays verified VIP status badge on profile, party rooms, and chat',
        icon_identifier: 'ic_vip_badge',
        level_required: 1,
      },
      {
        title: 'Exclusive Frames',
        description:
          'Access to unlock and equip premium animated avatar frames',
        icon_identifier: 'ic_frame',
        level_required: 5,
      },
      {
        title: 'Room Entry Effect',
        description:
          'Special entrance banner animation when joining party voice rooms',
        icon_identifier: 'ic_entry_effect',
        level_required: 10,
      },
      {
        title: 'Seat Priority',
        description:
          'Priority seating and microphone privilege in live party rooms',
        icon_identifier: 'ic_seat_priority',
        level_required: 15,
      },
      {
        title: 'Star Chat Creator',
        description:
          'Ability to charge coins for 1-to-1 Star Chat consultations',
        icon_identifier: 'ic_star_creator',
        level_required: 20,
      },
      {
        title: 'Custom Room Themes',
        description:
          'Unlock and apply customized animated backgrounds in owned party rooms',
        icon_identifier: 'ic_theme',
        level_required: 25,
      },
    ];

    return defaultPrivileges.map((p) => ({
      title: p.title,
      description: p.description,
      icon_identifier: p.icon_identifier,
      is_unlocked: userLevel >= p.level_required,
    }));
  }

  /**
   * User search. Exact public ID (`display_id`) matches come first, then an exact match on the
   * pre-2026-10 account ID ("old ID", flagged `matched_by: 'legacy_id'`), then name matches.
   * Emails only match exactly — never by substring — so accounts can't be enumerated.
   */
  async search(q: string, page = 1, limit = 20) {
    const take = Math.min(Math.max(limit, 1), 50);
    const skip = (Math.max(page, 1) - 1) * take;
    const trimmed = (q ?? '').trim();
    if (!trimmed) return [];
    const isNumeric = /^\d{1,18}$/.test(trimmed);
    const active = { accountStatus: 'active' as const, deletedAt: null };
    const include = { selectedFrame: true, selectedRoleFrame: true };

    type Found = NonNullable<Awaited<ReturnType<typeof this.findSearchUser>>>;
    const exact: Array<{ user: Found; by: 'display_id' | 'legacy_id' }> = [];
    if (page <= 1) {
      const byDisplay = await this.findSearchUser({ ...active, displayId: trimmed });
      if (byDisplay) exact.push({ user: byDisplay, by: 'display_id' });
      if (isNumeric) {
        const byLegacy = await this.findSearchUser({ ...active, id: BigInt(trimmed) });
        if (byLegacy && byLegacy.id !== byDisplay?.id) {
          exact.push({ user: byLegacy, by: 'legacy_id' });
        }
      }
    }

    const orConditions: Prisma.UserWhereInput[] = [
      { name: { contains: trimmed, mode: 'insensitive' } },
      { displayName: { contains: trimmed, mode: 'insensitive' } },
      { email: { equals: trimmed, mode: 'insensitive' } },
      { inviteCode: { equals: trimmed, mode: 'insensitive' } },
      { displayId: { startsWith: trimmed } },
    ];
    const users = await this.prisma.user.findMany({
      where: { ...active, OR: orConditions },
      skip,
      take,
      orderBy: { id: 'desc' },
      include,
    });
    const seen = new Set(exact.map((e) => e.user.id.toString()));
    const rows = [
      ...exact.map((e) => ({
        ...publicUserForApi(e.user, e.user.selectedFrame),
        matched_by: e.by,
      })),
      ...users
        .filter((u) => !seen.has(u.id.toString()))
        .map((u) => ({
          ...publicUserForApi(u, u.selectedFrame),
          matched_by: u.displayId === trimmed ? 'display_id' : 'name',
        })),
    ];
    return rows.slice(0, page <= 1 ? Math.max(take, exact.length) : take);
  }

  private findSearchUser(where: Prisma.UserWhereInput) {
    return this.prisma.user.findFirst({
      where,
      include: { selectedFrame: true, selectedRoleFrame: true },
    });
  }

  async showByDisplayId(viewerId: bigint | null, displayId: string) {
    const raw = String(displayId ?? '').trim();
    const target = raw
      ? await this.prisma.user.findFirst({
          where: { displayId: raw, deletedAt: null },
          select: { id: true },
        })
      : null;
    if (!target) {
      throw new NotFoundException({
        success: false,
        error: { code: 'NOT_FOUND', message: 'User not found' },
      });
    }
    return this.show(viewerId, target.id);
  }

  async show(viewerId: bigint | null, targetId: bigint | string) {
    const raw = String(targetId).trim();
    let user = null;
    if (/^\d{1,18}$/.test(raw)) {
      // Internal account id only. A number can be one user's id AND another user's public
      // display_id — an OR lookup returned whichever row came first (wrong person). Public IDs
      // go through `users/by-display-id/:displayId`; plain display ids still resolve here only
      // when no account has that internal id.
      user =
        (await this.prisma.user.findFirst({
          where: { id: BigInt(raw), deletedAt: null },
          include: { selectedFrame: true, selectedRoleFrame: true, svip: true },
        })) ??
        (await this.prisma.user.findFirst({
          where: { displayId: raw, deletedAt: null },
          include: { selectedFrame: true, selectedRoleFrame: true, svip: true },
        }));
    } else {
      user = await this.prisma.user.findFirst({
        where: { displayId: raw, deletedAt: null },
        include: { selectedFrame: true, selectedRoleFrame: true, svip: true },
      });
    }
    if (!user) {
      throw new NotFoundException({
        success: false,
        error: { code: 'NOT_FOUND', message: 'User not found' },
      });
    }

    const resolvedTargetId = user.id;
    if (
      viewerId &&
      viewerId !== resolvedTargetId &&
      (await svipLevelFor(this.prisma, viewerId)) < SVIP_STEALTH_LEVEL
    ) {
      await recordVisit(this.prisma, resolvedTargetId, viewerId).catch(() => undefined);
    }
    const [counts, medals, rechargeLevel] = await Promise.all([
      this.rawCounts(resolvedTargetId),
      wornMedals(this.prisma, resolvedTargetId),
      rechargeLevelFor(this.prisma, resolvedTargetId),
    ]);
    const achievements = await achievementMedals(
      this.prisma, resolvedTargetId, svipLevelOf(user.svip), rechargeLevel, user.level,
    );
    let isFollowing = false;
    let isFriend = false;
    let relationshipStatus = 'none';
    let isBlocked = false;
    let hasBlockedMe = false;
    let followRequestPending = false;

    if (viewerId) {
      const [follow, friendship, sentReq, recvReq, block, blockedBy] =
        await Promise.all([
          this.prisma.userFollower.findUnique({
            where: {
              followerId_followingId: {
                followerId: viewerId,
                followingId: resolvedTargetId,
              },
            },
          }),
          this.prisma.friendship.findFirst({
            where: {
              OR: [
                { userId: viewerId, friendId: resolvedTargetId },
                { userId: resolvedTargetId, friendId: viewerId },
              ],
            },
          }),
          this.prisma.friendRequest.findFirst({
            where: {
              senderId: viewerId,
              receiverId: resolvedTargetId,
              status: 'pending',
            },
          }),
          this.prisma.friendRequest.findFirst({
            where: {
              senderId: resolvedTargetId,
              receiverId: viewerId,
              status: 'pending',
            },
          }),
          this.prisma.blockedUser.findUnique({
            where: {
              blockerId_blockedId: { blockerId: viewerId, blockedId: resolvedTargetId },
            },
          }),
          this.prisma.blockedUser.findUnique({
            where: {
              blockerId_blockedId: { blockerId: resolvedTargetId, blockedId: viewerId },
            },
          }),
        ]);

      isFollowing = follow?.status === 'accepted';
      followRequestPending = follow?.status === 'pending';
      isFriend = !!friendship;
      if (isFriend) relationshipStatus = 'friends';
      else if (sentReq) relationshipStatus = 'request_sent';
      else if (recvReq) relationshipStatus = 'request_received';
      isBlocked = !!block;
      hasBlockedMe = !!blockedBy;
    }

    const privateLimited =
      (user.isPrivate || user.privateAccount) &&
      !isFriend &&
      !isFollowing &&
      viewerId !== resolvedTargetId;

    const currentRoom =
      viewerId && viewerId !== resolvedTargetId && !isBlocked && !hasBlockedMe
        ? await this.currentRoomFor(resolvedTargetId)
        : null;

    return {
      ...(viewerId === resolvedTargetId
        ? userForApi(user, user.selectedFrame, user.selectedRoleFrame)
        : publicUserForApi(user, user.selectedFrame, user.selectedRoleFrame)),
      friends_count: privateLimited ? 0 : counts.friends,
      followers_count: privateLimited ? 0 : counts.followers,
      following_count: privateLimited ? 0 : counts.following,
      is_following: isFollowing,
      isFollowing,
      is_friend: isFriend,
      isFriend,
      is_friend_request_sent: relationshipStatus === 'request_sent',
      relationship_status: relationshipStatus,
      friend_request_status: relationshipStatus,
      is_blocked: isBlocked,
      isBlocked,
      has_blocked_me: hasBlockedMe,
      hasBlockedMe,
      follow_request_pending: followRequestPending,
      private_profile_limited: privateLimited,
      is_private: user.isPrivate || user.privateAccount,
      worn_medals: medals,
      recharge_level: rechargeLevel,
      achievement_medals: achievements,
      current_room: currentRoom,
      is_in_room: !!currentRoom,
    };
  }

  /** The live room this user sits in now (for the profile "Join room" card), or null. */
  private async currentRoomFor(userId: bigint) {
    const member = await this.prisma.roomMember.findFirst({
      where: { userId, isActive: true, room: { isLive: true } },
      orderBy: { joinedAt: 'desc' },
      select: {
        room: {
          select: {
            id: true,
            displayId: true,
            title: true,
            coverImageUrl: true,
            isPrivate: true,
            owner: { select: { avatarUrl: true } },
          },
        },
      },
    });
    if (!member) return null;
    const r = member.room;
    const onlineCount = await this.prisma.roomMember.count({
      where: { roomId: r.id, isActive: true },
    });
    return {
      id: r.id,
      display_id: r.displayId,
      name: r.title,
      // Same picture the room list shows: the room picture, else the owner's avatar.
      cover_image_url: r.coverImageUrl || r.owner.avatarUrl,
      requires_password: r.isPrivate,
      online_count: onlineCount,
    };
  }

  async follow(viewerId: bigint, targetId: bigint) {
    if (viewerId === targetId) {
      throw new BadRequestException({
        success: false,
        error: { code: 'INVALID', message: 'Cannot follow yourself' },
      });
    }
    const target = await this.requireUser(targetId);
    const isFriend = await this.areFriends(viewerId, targetId);
    const status =
      target.isPrivate || target.privateAccount
        ? isFriend
          ? 'accepted'
          : 'pending'
        : 'accepted';

    await this.prisma.userFollower.upsert({
      where: {
        followerId_followingId: {
          followerId: viewerId,
          followingId: targetId,
        },
      },
      create: { followerId: viewerId, followingId: targetId, status },
      update: { status },
    });

    return {
      message: status === 'pending' ? 'Follow request sent' : 'Followed',
      follow_request_pending: status === 'pending',
    };
  }

  async unfollow(viewerId: bigint, targetId: bigint) {
    await this.prisma.userFollower.deleteMany({
      where: { followerId: viewerId, followingId: targetId },
    });
    return { message: 'Unfollowed' };
  }

  async addFriend(viewerId: bigint, targetId: bigint) {
    if (viewerId === targetId) {
      throw new BadRequestException({
        success: false,
        error: { code: 'INVALID', message: 'Cannot friend yourself' },
      });
    }
    await this.requireUser(targetId);

    const existingFriendship = await this.areFriends(viewerId, targetId);
    if (existingFriendship) {
      return { success: true, status: 'friends', _raw: true };
    }

    const incoming = await this.prisma.friendRequest.findFirst({
      where: {
        senderId: targetId,
        receiverId: viewerId,
        status: 'pending',
      },
    });
    if (incoming) {
      await this.acceptFriend(viewerId, targetId);
      return { success: true, status: 'request_received', _raw: true };
    }

    await this.prisma.friendRequest.upsert({
      where: {
        senderId_receiverId: { senderId: viewerId, receiverId: targetId },
      },
      create: {
        senderId: viewerId,
        receiverId: targetId,
        status: 'pending',
      },
      update: { status: 'pending' },
    });

    return { success: true, status: 'request_sent', _raw: true };
  }

  async acceptFriend(viewerId: bigint, otherId: bigint) {
    const [firstId, secondId] =
      viewerId < otherId ? [viewerId, otherId] : [otherId, viewerId];

    return this.prisma.$transaction(async (tx) => {
      const claim = await tx.friendRequest.updateMany({
        where: {
          OR: [
            { senderId: otherId, receiverId: viewerId, status: 'pending' },
            { senderId: viewerId, receiverId: otherId, status: 'pending' },
          ],
        },
        data: { status: 'accepted' },
      });

      if (claim.count === 0) {
        const existingFriendship = await tx.friendship.findUnique({
          where: { userId_friendId: { userId: viewerId, friendId: otherId } },
        });
        if (existingFriendship) {
          return { message: 'Friend request accepted' };
        }
        throw new BadRequestException({
          success: false,
          error: { code: 'NOT_FOUND', message: 'Friend request not found' },
        });
      }

      await tx.friendship.upsert({
        where: {
          userId_friendId: { userId: firstId, friendId: secondId },
        },
        create: { userId: firstId, friendId: secondId },
        update: {},
      });
      await tx.friendship.upsert({
        where: {
          userId_friendId: { userId: secondId, friendId: firstId },
        },
        create: { userId: secondId, friendId: firstId },
        update: {},
      });

      return { message: 'Friend request accepted' };
    });
  }

  async rejectFriend(viewerId: bigint, otherId: bigint) {
    await this.prisma.friendRequest.updateMany({
      where: {
        senderId: otherId,
        receiverId: viewerId,
        status: 'pending',
      },
      data: { status: 'rejected' },
    });
    return { message: 'Friend request rejected' };
  }

  async cancelFriendRequest(viewerId: bigint, otherId: bigint) {
    await this.prisma.friendRequest.updateMany({
      where: {
        senderId: viewerId,
        receiverId: otherId,
        status: 'pending',
      },
      data: { status: 'cancelled' },
    });
    return { message: 'Friend request cancelled' };
  }

  async unfriend(viewerId: bigint, otherId: bigint) {
    await this.prisma.friendship.deleteMany({
      where: {
        OR: [
          { userId: viewerId, friendId: otherId },
          { userId: otherId, friendId: viewerId },
        ],
      },
    });
    return { message: 'Unfriended' };
  }

  async friendRequests(userId: bigint, page = 1, limit = 20) {
    const take = Math.min(Math.max(limit, 1), 50);
    const skip = (Math.max(page, 1) - 1) * take;
    const rows = await this.prisma.friendRequest.findMany({
      where: { receiverId: userId, status: 'pending' },
      include: { sender: true },
      skip,
      take,
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((r) => ({
      id: Number(r.id),
      user_id: Number(r.senderId),
      name: r.sender.displayName ?? r.sender.name,
      avatar: r.sender.avatarUrl,
      avatar_url: r.sender.avatarUrl,
      level: r.sender.level,
    }));
  }

  async friendRequestsCount(userId: bigint) {
    const count = await this.prisma.friendRequest.count({
      where: { receiverId: userId, status: 'pending' },
    });
    return { count };
  }

  /**
   * Private accounts' follower / following / friend lists are visible only to the owner, their
   * friends and accepted followers — the same rule [show] uses to zero the counts.
   */
  private async canSeeConnections(viewerId: bigint | null, targetId: bigint): Promise<boolean> {
    if (viewerId != null && viewerId === targetId) return true;
    const target = await this.prisma.user.findUnique({
      where: { id: targetId },
      select: { isPrivate: true, privateAccount: true },
    });
    if (!target) return false;
    if (!target.isPrivate && !target.privateAccount) return true;
    if (viewerId == null) return false;
    const [friend, follow] = await Promise.all([
      this.prisma.friendship.findFirst({
        where: { userId: targetId, friendId: viewerId },
        select: { userId: true },
      }),
      this.prisma.userFollower.findUnique({
        where: { followerId_followingId: { followerId: viewerId, followingId: targetId } },
        select: { status: true },
      }),
    ]);
    return !!friend || follow?.status === 'accepted';
  }

  async followers(userId: bigint, page = 1, limit = 20, viewerId: bigint | null = null) {
    if (!(await this.canSeeConnections(viewerId, userId))) return [];
    const take = Math.min(Math.max(limit, 1), 50);
    const skip = (Math.max(page, 1) - 1) * take;
    const rows = await this.prisma.userFollower.findMany({
      where: { followingId: userId, status: 'accepted' },
      include: { follower: { include: { selectedFrame: true, selectedRoleFrame: true } } },
      skip,
      take,
    });
    return rows.map((r) => publicUserForApi(r.follower, r.follower.selectedFrame));
  }

  async following(userId: bigint, page = 1, limit = 20, viewerId: bigint | null = null) {
    if (!(await this.canSeeConnections(viewerId, userId))) return [];
    const take = Math.min(Math.max(limit, 1), 50);
    const skip = (Math.max(page, 1) - 1) * take;
    const rows = await this.prisma.userFollower.findMany({
      where: { followerId: userId, status: 'accepted' },
      include: { following: { include: { selectedFrame: true, selectedRoleFrame: true } } },
      skip,
      take,
    });
    return rows.map((r) => publicUserForApi(r.following, r.following.selectedFrame));
  }

  async friends(userId: bigint, page = 1, limit = 20, viewerId: bigint | null = null) {
    if (!(await this.canSeeConnections(viewerId, userId))) return [];
    const take = Math.min(Math.max(limit, 1), 50);
    const skip = (Math.max(page, 1) - 1) * take;
    const rows = await this.prisma.friendship.findMany({
      where: { userId },
      include: { friend: { include: { selectedFrame: true, selectedRoleFrame: true } } },
      skip,
      take,
    });
    return rows.map((r) => ({
      id: Number(r.friend.id),
      name: r.friend.displayName ?? r.friend.name,
      avatar_url: r.friend.avatarUrl,
      ...presenceFields(r.friend),
      selected_frame_id: r.friend.selectedFrameId
        ? Number(r.friend.selectedFrameId)
        : null,
      ...selectedFrameClientFields(r.friend.selectedFrame),
    }));
  }

  async block(viewerId: bigint, targetId: bigint) {
    if (viewerId === targetId) {
      throw new BadRequestException({
        success: false,
        error: { code: 'INVALID', message: 'Cannot block yourself' },
      });
    }
    await this.requireUser(targetId);
    await this.prisma.blockedUser.upsert({
      where: {
        blockerId_blockedId: { blockerId: viewerId, blockedId: targetId },
      },
      create: { blockerId: viewerId, blockedId: targetId },
      update: {},
    });
    await this.prisma.friendship.deleteMany({
      where: {
        OR: [
          { userId: viewerId, friendId: targetId },
          { userId: targetId, friendId: viewerId },
        ],
      },
    });
    await this.prisma.userFollower.deleteMany({
      where: {
        OR: [
          { followerId: viewerId, followingId: targetId },
          { followerId: targetId, followingId: viewerId },
        ],
      },
    });
    return { message: 'User blocked' };
  }

  async unblock(viewerId: bigint, targetId: bigint) {
    await this.prisma.blockedUser.deleteMany({
      where: { blockerId: viewerId, blockedId: targetId },
    });
    return { message: 'User unblocked' };
  }

  async blockedUsers(userId: bigint) {
    const rows = await this.prisma.blockedUser.findMany({
      where: { blockerId: userId },
      include: { blocked: true },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((r) => ({
      id: Number(r.blocked.id),
      name: r.blocked.displayName ?? r.blocked.name,
      avatar_url: r.blocked.avatarUrl,
    }));
  }

  async registerDevice(
    userId: bigint,
    body: { device_id?: string; platform?: string; fcm_token?: string },
  ) {
    if (body.fcm_token) {
      await this.prisma.user.update({
        where: { id: userId },
        data: { fcmToken: body.fcm_token },
      });
    }
    await this.prisma.userDevice.create({
      data: {
        userId,
        deviceId: body.device_id ?? null,
        platform: body.platform ?? null,
        fcmToken: body.fcm_token ?? null,
      },
    });
    return { message: 'Device registered' };
  }

  async updateFcmToken(userId: bigint, fcmToken: string) {
    await this.prisma.user.update({
      where: { id: userId },
      data: { fcmToken },
    });
    return { message: 'FCM token updated' };
  }

  async starAccounts(page = 1, limit = 20) {
    const take = Math.min(Math.max(limit, 1), 50);
    const skip = (Math.max(page, 1) - 1) * take;
    const users = await this.prisma.user.findMany({
      where: { isStarAccount: true, accountStatus: 'active', deletedAt: null },
      include: { selectedFrame: true, selectedRoleFrame: true },
      orderBy: [{ starRank: 'asc' }, { id: 'desc' }],
      skip,
      take,
    });
    return users.map((u) => ({
      id: Number(u.id),
      name: u.displayName ?? u.name,
      avatar_url: u.avatarUrl,
      level: u.level,
      is_online: presenceFields(u).is_online,
      country: u.country,
      selected_frame_id: u.selectedFrameId ? Number(u.selectedFrameId) : null,
      ...selectedFrameClientFields(u.selectedFrame),
      star_rank: u.starRank,
      star_bio_tag: u.starBioTag,
      audio_call_rate: u.audioCallRate,
      video_call_rate: u.videoCallRate,
    }));
  }

  async starAccount(userId: bigint) {
    const u = await this.prisma.user.findFirst({
      where: { id: userId, isStarAccount: true, deletedAt: null },
      include: { selectedFrame: true, selectedRoleFrame: true },
    });
    if (!u) {
      throw new NotFoundException({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Star account not found' },
      });
    }
    return {
      id: Number(u.id),
      name: u.displayName ?? u.name,
      avatar_url: u.avatarUrl,
      level: u.level,
      is_online: presenceFields(u).is_online,
      country: u.country,
      selected_frame_id: u.selectedFrameId ? Number(u.selectedFrameId) : null,
      ...selectedFrameClientFields(u.selectedFrame),
      star_rank: u.starRank,
      star_bio_tag: u.starBioTag,
      audio_call_rate: u.audioCallRate,
      video_call_rate: u.videoCallRate,
    };
  }

  async report(
    reporterId: bigint,
    reportedId: bigint,
    reason: string,
    description?: string,
  ) {
    const allowed = [
      'SPAM',
      'HARASSMENT',
      'INAPPROPRIATE_CONTENT',
      'HATE_SPEECH',
      'NUDITY_OR_SEXUAL_CONTENT',
      'OTHER',
    ];
    if (!allowed.includes(reason)) {
      throw new BadRequestException({
        success: false,
        error: { code: 'INVALID_REASON', message: 'Invalid report reason' },
      });
    }
    await this.requireUser(reportedId);
    await this.prisma.userReport.create({
      data: {
        reporterId,
        reportedId,
        reason,
        description: description ?? null,
      },
    });
    return { message: 'Report submitted' };
  }

  reportReasons() {
    return [
      'SPAM',
      'HARASSMENT',
      'INAPPROPRIATE_CONTENT',
      'HATE_SPEECH',
      'NUDITY_OR_SEXUAL_CONTENT',
      'OTHER',
    ];
  }

  async deleteAccount(userId: bigint) {
    const { email, phone } = await this.requireUser(userId);
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        // Freed for a new signup, but kept aside so support can restore the account (see purgeDeletedLogins).
        deletedEmail: email,
        deletedPhone: phone,
        accountStatus: 'deleted',
        deletedAt: new Date(),
        email: `deleted_${userId}@deleted.local`,
        phone: null,
      },
    });
    await this.prisma.refreshToken.deleteMany({ where: { userId } });
    return { message: 'Account deleted' };
  }

  /** After 30 days a deleted account's saved email / phone is erased; the delete-account page promises this. */
  @Cron('15 4 * * *')
  async purgeDeletedLogins() {
    await this.prisma.user.updateMany({
      where: {
        deletedAt: { lt: new Date(Date.now() - 30 * 86_400_000) },
        OR: [{ deletedEmail: { not: null } }, { deletedPhone: { not: null } }],
      },
      data: { deletedEmail: null, deletedPhone: null },
    });
  }

  private async requireUser(id: bigint) {
    const user = await this.prisma.user.findFirst({
      where: { id, deletedAt: null, accountStatus: { not: 'deleted' } },
    });
    if (!user) {
      throw new NotFoundException({
        success: false,
        error: { code: 'NOT_FOUND', message: 'User not found' },
      });
    }
    return user;
  }

  async giftGallery(
    userId: bigint,
    page = 1,
    limit = 20,
    direction: 'received' | 'sent' = 'received',
  ) {
    const take = Math.min(Math.max(limit, 1), 50);
    const skip = (Math.max(page, 1) - 1) * take;
    const uidNum = Number(userId);
    const uidStr = String(userId);

    // Fetch a wide window of gift debits, then group in memory.
    // Prisma JSON path filters are unreliable across PG/MySQL for nested meta.
    const rows = await this.prisma.coinTransaction.findMany({
      where:
        direction === 'sent'
          ? { userId, type: { in: ['GIFT', 'gift'] }, coinAmount: { lt: 0 } }
          : { type: { in: ['GIFT', 'gift'] }, coinAmount: { lt: 0 } },
      orderBy: { id: 'desc' },
      take: 2000,
    });

    const grouped = new Map<
      string,
      {
        giftId: number;
        count: number;
        lastAt: Date;
      }
    >();
    for (const row of rows) {
      const meta = (row.meta ?? {}) as {
        gift_id?: number | string;
        quantity?: number | string;
        receiver_id?: number | string;
      };
      if (direction === 'received') {
        const rid = meta.receiver_id;
        if (rid === undefined || rid === null) continue;
        if (Number(rid) !== uidNum && String(rid) !== uidStr) continue;
      }
      const giftId = Number(meta.gift_id ?? 0);
      if (!giftId) continue;
      const prev = grouped.get(String(giftId));
      const qty = Number(meta.quantity ?? 1) || 1;
      grouped.set(String(giftId), {
        giftId,
        count: (prev?.count ?? 0) + qty,
        lastAt: prev?.lastAt ?? row.createdAt,
      });
    }
    const catalog = await this.prisma.gift.findMany();
    const byId = new Map(catalog.map((g) => [Number(g.id), g]));
    const gifts = [...grouped.values()]
      .sort((a, b) => b.count - a.count)
      .slice(skip, skip + take)
      .map((g) => {
        const item = byId.get(g.giftId);
        return {
          id: String(g.giftId),
          gift_id: String(g.giftId),
          gift_key: item?.giftKey ?? null,
          name: item?.name ?? `Gift ${g.giftId}`,
          icon_url: item?.imageUrl ?? null,
          count_received: g.count,
          rarity: null,
          source: direction === 'sent' ? 'sent' : 'room',
          last_received_at: g.lastAt.toISOString(),
        };
      });
    return {
      total_gifts_collected: [...grouped.values()].reduce(
        (s, g) => s + g.count,
        0,
      ),
      max_gifts_available: catalog.length,
      gifts,
    };
  }

  private async areFriends(a: bigint, b: bigint) {
    const row = await this.prisma.friendship.findFirst({
      where: {
        OR: [
          { userId: a, friendId: b },
          { userId: b, friendId: a },
        ],
      },
    });
    return !!row;
  }

  private async rawCounts(userId: bigint) {
    const [friends, followers, following, friendRequests] = await Promise.all([
      this.prisma.friendship.count({ where: { userId } }),
      this.prisma.userFollower.count({
        where: { followingId: userId, status: 'accepted' },
      }),
      this.prisma.userFollower.count({
        where: { followerId: userId, status: 'accepted' },
      }),
      this.prisma.friendRequest.count({
        where: { receiverId: userId, status: 'pending' },
      }),
    ]);
    return { friends, followers, following, friendRequests };
  }

  private async countsFor(userId: bigint) {
    const c = await this.rawCounts(userId);
    return {
      friends_count: c.friends,
      followers_count: c.followers,
      following_count: c.following,
      friend_requests_count: c.friendRequests,
    };
  }
}
