import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { clearAdminSettingsCache } from '../../common/cache/admin-settings-cache';
import { FcmService } from '../../common/fcm/fcm.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { catalogClientFields } from '../../common/utils/catalog-media';
import { REWARD_ONLY_FRAME_CATEGORIES, LedgerService } from '../wallet/ledger.service';
import {
  LEVEL_REWARD_KEYS,
  LevelRewardRow,
  LevelRewardSettings,
  levelRewardSettings,
  parseRewardRows,
  splitDue,
} from './level-reward.rules';

type Tx = Prisma.TransactionClient;

/** Frames from their own system (reward, role, CP, SVIP, private) are never handed out as a level reward. */
const NOT_GIVABLE_FRAMES = new Set([...REWARD_ONLY_FRAME_CATEGORIES, 'relationship']);
const DAY_MS = 86_400_000;

@Injectable()
export class LevelRewardService {
  private readonly logger = new Logger(LevelRewardService.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly fcm: FcmService,
    private readonly ledger: LedgerService,
  ) {}

  private async settings() {
    const row = await this.prisma.adminSetting.findUnique({ where: { id: 1 }, select: { extraSettings: true } });
    return levelRewardSettings(row?.extraSettings);
  }

  /** Every minute: users who passed a reward level and have no grant for it yet (also the catch-up for old levels). */
  @Cron('* * * * *')
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const s = await this.settings();
      if (!s.enabled || s.rows.length === 0) return;
      const levels = s.rows.map((r) => r.level);
      const users = await this.prisma.$queryRaw<{ id: bigint }[]>`
        SELECT DISTINCT u.id FROM users u
          JOIN unnest(${levels}::int[]) AS l(level) ON l.level <= u.level
         WHERE u.deleted_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM level_reward_grants g WHERE g.user_id = u.id AND g.level = l.level)
         LIMIT 200`;
      for (const { id } of users)
        await this.sync(id, s).catch((e) => this.logger.warn(`level reward(${id}) failed: ${String(e)}`));
    } catch (e) {
      this.logger.warn(`level reward sweep failed: ${String(e)}`);
    } finally {
      this.running = false;
    }
  }

  /** Give the user every reward level they passed and don't have yet (newest few; older ones are marked skipped). */
  async sync(userId: bigint, s: LevelRewardSettings) {
    if (!s.enabled || s.rows.length === 0) return;
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { level: true } });
    if (!user) return;
    const had = await this.prisma.levelRewardGrant.findMany({ where: { userId }, select: { level: true } });
    const have = new Set(had.map((h) => h.level));
    const due = s.rows.filter((r) => r.level <= user.level && !have.has(r.level));
    if (due.length === 0) return;
    const { give, skip } = splitDue(due, s.backfill);
    const given: Array<{ row: LevelRewardRow; items: string[] }> = [];
    try {
      await this.prisma.$transaction(async (tx) => {
        for (const r of skip)
          await tx.levelRewardGrant.create({ data: { userId, level: r.level, skipped: true } });
        for (const r of give) {
          // Unique (user, level): a second sync running at the same time fails here and gives nothing.
          await tx.levelRewardGrant.create({
            data: { userId, level: r.level, coins: BigInt(r.coins), frameId: r.frameId, entryBarId: r.entryBarId },
          });
          const items: string[] = [];
          if (r.coins > 0) {
            await this.ledger.creditCoins(tx, userId, r.coins, 'LEVEL_REWARD', `Level ${r.level} reward`, `level_reward_${r.level}`, null, {
              source: 'level_reward',
              level: r.level,
            });
            items.push(`${r.coins.toLocaleString('en-US')} coins`);
          }
          if (r.frameId) {
            const name = await this.giveFrame(tx, userId, r.frameId, r.frameDays);
            if (name) items.push(`frame "${name}" (${r.frameDays} days)`);
          }
          if (r.entryBarId) {
            const name = await this.giveEntryBar(tx, userId, r.entryBarId, r.entryBarDays);
            if (name) items.push(`entry bar "${name}" (${r.entryBarDays} days)`);
          }
          given.push({ row: r, items });
        }
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return;
      throw e;
    }
    for (const g of given)
      await this.fcm.sendUserNotification({
        userId,
        title: `Level ${g.row.level} reward!`,
        body: g.items.length ? `You got ${g.items.join(', ')}.` : `You reached level ${g.row.level}.`,
        data: { type: 'level_reward', level: String(g.row.level) },
      });
  }

  /** Timed frame. Never shortens one the user already has. Returns its name, or null when it is gone / off. */
  private async giveFrame(tx: Tx, userId: bigint, frameId: bigint, days: number) {
    const f = await tx.frame.findFirst({ where: { id: frameId, isActive: true } });
    if (!f || NOT_GIVABLE_FRAMES.has((f.category ?? '').toLowerCase())) return null;
    const expires = new Date(Date.now() + days * DAY_MS);
    const owned = await tx.userUnlockedFrame.findUnique({
      where: { userId_frameId: { userId, frameId } },
      select: { expiresAt: true },
    });
    if (!owned)
      await tx.userUnlockedFrame.create({
        data: { userId, frameId, coinsPaid: 0, unlockType: 'level_reward', durationDays: days, expiresAt: expires },
      });
    else if (owned.expiresAt && owned.expiresAt < expires)
      await tx.userUnlockedFrame.update({
        where: { userId_frameId: { userId, frameId } },
        data: { durationDays: days, expiresAt: expires },
      });
    return f.name;
  }

  /** Timed entry bar. Never shortens one the user already has (a forever bar stays forever). */
  private async giveEntryBar(tx: Tx, userId: bigint, entryBarId: bigint, days: number) {
    const b = await tx.entryBar.findFirst({ where: { id: entryBarId, isActive: true, svipLevel: 0 } });
    if (!b) return null;
    const expires = new Date(Date.now() + days * DAY_MS);
    const owned = await tx.userEntryBar.findUnique({
      where: { userId_entryBarId: { userId, entryBarId } },
      select: { expiresAt: true },
    });
    if (!owned) await tx.userEntryBar.create({ data: { userId, entryBarId, expiresAt: expires, coinsPaid: 0n } });
    else if (owned.expiresAt < expires)
      await tx.userEntryBar.update({ where: { userId_entryBarId: { userId, entryBarId } }, data: { expiresAt: expires } });
    // Already wearing it as a bought bar: the room reads its end from the user row.
    await tx.user.updateMany({
      where: { id: userId, selectedEntryBarId: entryBarId, selectedEntryBarPaidUntil: { not: null, lt: expires } },
      data: { selectedEntryBarPaidUntil: expires },
    });
    return b.name;
  }

  /** For the app: what each reward level gives and where this user stands. Opening it also gives what is due. */
  async mine(userId: bigint) {
    const s = await this.settings();
    if (!s.enabled || s.rows.length === 0) return { enabled: false };
    await this.sync(userId, s).catch((e) => this.logger.warn(`level reward(${userId}) failed: ${String(e)}`));
    const [user, grants, frames, bars] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { level: true } }),
      this.prisma.levelRewardGrant.findMany({ where: { userId }, select: { level: true, skipped: true } }),
      this.prisma.frame.findMany({ where: { id: { in: s.rows.flatMap((r) => (r.frameId ? [r.frameId] : [])) } } }),
      this.prisma.entryBar.findMany({ where: { id: { in: s.rows.flatMap((r) => (r.entryBarId ? [r.entryBarId] : [])) } } }),
    ]);
    const status = new Map(grants.map((g) => [g.level, g.skipped ? 'skipped' : 'given']));
    return {
      enabled: true,
      level: user.level,
      rewards: s.rows.map((r) => {
        const f = r.frameId ? frames.find((x) => x.id === r.frameId && x.isActive) : undefined;
        const b = r.entryBarId ? bars.find((x) => x.id === r.entryBarId && x.isActive) : undefined;
        return {
          level: r.level,
          status: status.get(r.level) ?? (user.level >= r.level ? 'due' : 'locked'),
          coins: r.coins,
          frame: f ? { id: Number(f.id), name: f.name, days: r.frameDays, ...catalogClientFields(f.imageUrl, f.animationUrl) } : null,
          entry_bar: b ? { id: Number(b.id), name: b.name, days: r.entryBarDays, ...catalogClientFields(b.imageUrl, b.animationUrl) } : null,
        };
      }),
    };
  }

  // ---- admin panel ----

  async adminGet() {
    const s = await this.settings();
    const counts = await this.prisma.levelRewardGrant.groupBy({
      by: ['level'],
      where: { skipped: false },
      _count: { _all: true },
    });
    return {
      enabled: s.enabled,
      backfill: s.backfill,
      rows: s.rows.map((r) => ({
        level: r.level,
        coins: r.coins,
        frame_id: r.frameId ? Number(r.frameId) : null,
        frame_days: r.frameDays,
        entry_bar_id: r.entryBarId ? Number(r.entryBarId) : null,
        entry_bar_days: r.entryBarDays,
        users: counts.find((c) => c.level === r.level)?._count._all ?? 0,
      })),
    };
  }

  async adminUpdate(body: { enabled?: unknown; backfill?: unknown; rows?: unknown }, actorId: bigint) {
    const bad = (m: string): never => {
      throw new BadRequestException({ success: false, error: { code: 'INVALID', message: m } });
    };
    const rows = parseRewardRows(body?.rows);
    const maxLevel = await this.prisma.level.aggregate({ _max: { level: true } });
    for (const r of rows) if (r.level > (maxLevel._max.level ?? 0)) bad(`Level ${r.level} does not exist`);
    const backfill = Number(body?.backfill);
    if (!Number.isInteger(backfill) || backfill < 1 || backfill > 50) bad('Catch-up must be 1–50');
    const [frames, bars] = await Promise.all([
      this.prisma.frame.findMany({ where: { id: { in: rows.flatMap((r) => (r.frameId ? [r.frameId] : [])) } } }),
      this.prisma.entryBar.findMany({ where: { id: { in: rows.flatMap((r) => (r.entryBarId ? [r.entryBarId] : [])) } } }),
    ]);
    for (const r of rows) {
      const f = r.frameId ? frames.find((x) => x.id === r.frameId) : null;
      if (r.frameId && !f?.isActive) bad(`Level ${r.level}: that frame does not exist or is off`);
      if (f && NOT_GIVABLE_FRAMES.has((f.category ?? '').toLowerCase()))
        bad(`Level ${r.level}: reward, role, CP, SVIP and private frames cannot be given here`);
      const b = r.entryBarId ? bars.find((x) => x.id === r.entryBarId) : null;
      if (r.entryBarId && !b?.isActive) bad(`Level ${r.level}: that entry bar does not exist or is off`);
      if (b && b.svipLevel > 0) bad(`Level ${r.level}: SVIP entry bars cannot be given here`);
    }
    const enabled = body?.enabled === true || body?.enabled === 'true';
    if (enabled && rows.length === 0) bad('Set at least one level reward before turning this on');
    const k = LEVEL_REWARD_KEYS;
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.adminSetting.findUnique({ where: { id: 1 } });
      const extra = (row?.extraSettings as Record<string, unknown> | null) ?? {};
      const merged = {
        ...extra,
        [k.enabled]: enabled,
        [k.backfill]: backfill,
        [k.rows]: rows.map((r) => ({
          level: r.level,
          coins: r.coins,
          frame_id: r.frameId ? Number(r.frameId) : null,
          frame_days: r.frameDays,
          entry_bar_id: r.entryBarId ? Number(r.entryBarId) : null,
          entry_bar_days: r.entryBarDays,
        })),
      };
      await tx.adminSetting.upsert({ where: { id: 1 }, create: { id: 1, extraSettings: merged }, update: { extraSettings: merged } });
    });
    clearAdminSettingsCache();
    this.logger.log(`Level rewards updated by admin ${actorId}`);
    return this.adminGet();
  }
}
