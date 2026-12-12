import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { cachedAdminSettings, clearAdminSettingsCache } from '../../common/cache/admin-settings-cache';
import { FcmService } from '../../common/fcm/fcm.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { catalogClientFields, sanitizeMediaUrl } from '../../common/utils/catalog-media';
import { REWARD_ONLY_FRAME_CATEGORIES } from '../wallet/ledger.service';
import { RechargeRewardService } from '../recharge-reward/recharge-reward.service';
import {
  OfferItem,
  POPUP_AUDIENCES,
  POPUP_KEYS,
  POPUP_TYPES,
  Viewer,
  audienceMatches,
  istDayStart,
  mayShowAny,
  offerPaused,
  parseOfferItems,
  percentOff,
  popupSettings,
} from './popup.rules';

const OFFER = 'offer';
const NOT_GIVABLE_FRAMES = new Set([...REWARD_ONLY_FRAME_CATEGORIES, 'relationship']);
/** Paid offers this old are not looked at any more by the grant sweep. */
const LOOK_BACK_MS = 3 * 86_400_000;

const bad = (message: string): never => {
  throw new BadRequestException({ success: false, error: { code: 'INVALID', message } });
};

@Injectable()
export class PopupService {
  private readonly logger = new Logger(PopupService.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly rewards: RechargeRewardService,
    private readonly fcm: FcmService,
  ) {}

  // ---- app ----

  /** The popup to show now (and counted as shown), or null. Called when the app opens.
   *  `enabled` tells the app the old home sale popup must stay quiet (one popup system at a time). */
  async next(userId: bigint) {
    const s = popupSettings((await cachedAdminSettings(this.prisma))?.extraSettings);
    if (!s.enabled) return { enabled: false, popup: null };
    const now = new Date();
    const [v] = await this.prisma.$queryRaw<
      { balance: bigint; paid: number; last_paid: Date | null; today: number; last_shown: Date | null }[]
    >`
      SELECT u.wallet_balance AS balance,
        (SELECT COUNT(*)::int FROM coin_purchase_transactions WHERE user_id = u.id AND status = 'success') AS paid,
        (SELECT MAX(updated_at) FROM coin_purchase_transactions WHERE user_id = u.id AND status = 'success') AS last_paid,
        (SELECT COUNT(*)::int FROM app_popup_views WHERE user_id = u.id AND created_at >= ${istDayStart(now)}) AS today,
        (SELECT MAX(created_at) FROM app_popup_views WHERE user_id = u.id) AS last_shown
      FROM users u WHERE u.id = ${userId}`;
    if (!v) return { enabled: true, popup: null };
    const viewer: Viewer = {
      balance: BigInt(v.balance),
      paidCount: v.paid,
      lastPaidAt: v.last_paid,
      shownToday: v.today,
      lastShownAt: v.last_shown,
    };
    if (!mayShowAny(s, viewer, now)) return { enabled: true, popup: null };

    const popups = await this.prisma.appPopup.findMany({
      where: {
        isActive: true,
        OR: [{ startsAt: null }, { startsAt: { lte: now } }],
        AND: [{ OR: [{ endsAt: null }, { endsAt: { gt: now } }] }],
      },
      orderBy: [{ priority: 'desc' }, { id: 'desc' }],
    });
    for (const p of popups) {
      if (!audienceMatches(p.audience, s, viewer)) continue;
      let packages: Awaited<ReturnType<PopupService['offerPackagesFor']>> = [];
      if (p.type === 'recharge_offer') {
        if (offerPaused(s, viewer, now)) continue;
        packages = await this.offerPackagesFor(userId, p.packageIds);
        if (packages.length === 0) continue; // nothing left this user may buy
      }
      await this.prisma.appPopupView.create({ data: { userId, popupId: p.id } });
      return {
        enabled: true,
        popup: {
          id: Number(p.id),
          type: p.type,
          title: p.title,
          image_url: sanitizeMediaUrl(p.imageUrl),
          action_target: p.actionTarget,
          ends_at: p.endsAt?.toISOString() ?? null,
          packages,
        },
      };
    }
    return { enabled: true, popup: null };
  }

  /** Active offer packages of a popup that this user may still buy, with their extras. */
  private async offerPackagesFor(userId: bigint, ids: bigint[]) {
    if (ids.length === 0) return [];
    const [pkgs, extras, bought] = await Promise.all([
      this.prisma.coinPackage.findMany({ where: { id: { in: ids }, isActive: true, audience: OFFER } }),
      this.prisma.offerPackage.findMany({ where: { packageId: { in: ids } } }),
      this.prisma.coinPurchaseTransaction.groupBy({
        by: ['packageId'],
        where: { userId, packageId: { in: ids }, status: 'success' },
        _count: { _all: true },
      }),
    ]);
    const extraOf = new Map(extras.map((e) => [e.packageId, e]));
    const boughtOf = new Map(bought.map((b) => [b.packageId, b._count._all]));
    const items = await this.itemDetails(extras.flatMap((e) => parseOfferItems(e.items)));
    return ids
      .map((id) => pkgs.find((p) => p.id === id))
      .filter((p): p is NonNullable<typeof p> => !!p)
      .filter((p) => (boughtOf.get(p.id) ?? 0) < (extraOf.get(p.id)?.perUserLimit ?? 1))
      .map((p) => {
        const price = Number(p.price);
        const original = p.originalPrice ? Number(p.originalPrice) : null;
        return {
          id: Number(p.id),
          coins: p.coins,
          currency: p.currency,
          price,
          original_price: original,
          percent_off: percentOff(price, original),
          items: parseOfferItems(extraOf.get(p.id)?.items)
            .map((i) => items.get(`${i.type}:${i.id}`) && { ...items.get(`${i.type}:${i.id}`)!, days: i.days })
            .filter(Boolean),
        };
      });
  }

  /** Name + picture of each frame / entry bar, keyed 'frame:3'. Items that are off are left out. */
  private async itemDetails(items: OfferItem[]) {
    const ids = (t: string) => [...new Set(items.filter((i) => i.type === t).map((i) => BigInt(i.id)))];
    const [frames, bars] = await Promise.all([
      this.prisma.frame.findMany({ where: { id: { in: ids('frame') }, isActive: true } }),
      this.prisma.entryBar.findMany({ where: { id: { in: ids('entry_bar') }, isActive: true, svipLevel: 0 } }),
    ]);
    const out = new Map<string, Record<string, unknown>>();
    for (const f of frames)
      out.set(`frame:${f.id}`, { type: 'frame', id: Number(f.id), name: f.name, ...catalogClientFields(f.imageUrl, f.animationUrl) });
    for (const b of bars)
      out.set(`entry_bar:${b.id}`, { type: 'entry_bar', id: Number(b.id), name: b.name, ...catalogClientFields(b.imageUrl, b.animationUrl) });
    return out;
  }

  // ---- giving offer extras after payment ----

  /** Every minute: paid offer packages get their frame / entry bar days, once per purchase. */
  @Cron('* * * * *')
  async grantPaidOffers() {
    if (this.running) return;
    this.running = true;
    try {
      const rows = await this.prisma.$queryRaw<{ id: bigint; user_id: bigint; package_id: bigint }[]>`
        SELECT p.id, p.user_id, p.package_id
          FROM coin_purchase_transactions p
          JOIN coin_packages c ON c.id = p.package_id AND c.audience = ${OFFER}
         WHERE p.status = 'success' AND p.updated_at >= ${new Date(Date.now() - LOOK_BACK_MS)}
           AND NOT EXISTS (SELECT 1 FROM offer_grants g WHERE g.purchase_id = p.id)
         ORDER BY p.id LIMIT 100`;
      for (const r of rows)
        await this.grantOne(r.id, r.user_id, r.package_id).catch((e) =>
          this.logger.warn(`offer grant(${r.id}) failed: ${String(e)}`),
        );
    } catch (e) {
      this.logger.warn(`offer grant sweep failed: ${String(e)}`);
    } finally {
      this.running = false;
    }
  }

  // shortcut: a Razorpay refund does not take offer frame / bar days back (recharge rewards do); add it if refunds of offers happen.
  private async grantOne(purchaseId: bigint, userId: bigint, packageId: bigint) {
    const extra = await this.prisma.offerPackage.findUnique({ where: { packageId } });
    const items = parseOfferItems(extra?.items);
    const names: string[] = [];
    await this.prisma.$transaction(async (tx) => {
      // The PK makes a second worker's insert fail, rolling its whole grant back.
      await tx.offerGrant.create({ data: { purchaseId, userId, packageId, given: [] } });
      const given: OfferItem[] = [];
      const now = new Date();
      for (const i of items) {
        if (i.type === 'frame') {
          const f = await tx.frame.findFirst({ where: { id: BigInt(i.id), isActive: true } });
          if (!f) continue;
          given.push({ ...i, days: await this.rewards.addFrameDays(tx, userId, f.id, i.days, now, 'offer') });
          names.push(`${f.name} (${i.days} days)`);
        } else {
          const b = await tx.entryBar.findFirst({ where: { id: BigInt(i.id), isActive: true, svipLevel: 0 } });
          if (!b) continue;
          given.push({ ...i, days: await this.rewards.addEntryBarDays(tx, userId, b.id, i.days, now) });
          names.push(`${b.name} (${i.days} days)`);
        }
      }
      await tx.offerGrant.update({ where: { purchaseId }, data: { given: given as unknown as Prisma.InputJsonValue } });
    });
    if (names.length)
      await this.fcm.sendUserNotification({
        userId,
        title: 'Offer bonus added',
        body: `Thanks for your purchase! You got ${names.join(', ')}.`,
        data: { type: 'offer_bonus' },
      });
  }

  // ---- admin panel ----

  async adminGet() {
    const row = await this.prisma.adminSetting.findUnique({ where: { id: 1 }, select: { extraSettings: true } });
    const s = popupSettings(row?.extraSettings);
    const [popups, packages, extras, views, grants] = await Promise.all([
      this.prisma.appPopup.findMany({ orderBy: [{ isActive: 'desc' }, { priority: 'desc' }, { id: 'desc' }] }),
      this.prisma.coinPackage.findMany({ where: { audience: OFFER }, orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] }),
      this.prisma.offerPackage.findMany(),
      this.prisma.appPopupView.groupBy({ by: ['popupId'], _count: { _all: true } }),
      this.prisma.offerGrant.groupBy({ by: ['packageId'], _count: { _all: true } }),
    ]);
    const extraOf = new Map(extras.map((e) => [e.packageId, e]));
    const viewsOf = new Map(views.map((x) => [x.popupId, x._count._all]));
    const soldOf = new Map(grants.map((x) => [x.packageId, x._count._all]));
    const k = POPUP_KEYS;
    return {
      settings: {
        [k.enabled]: s.enabled,
        [k.cooldownMinutes]: s.cooldownMinutes,
        [k.maxPerDay]: s.maxPerDay,
        [k.lowBalanceCoins]: s.lowBalanceCoins,
        [k.pauseAfterPurchaseHours]: s.pauseAfterPurchaseHours,
      },
      popups: popups.map((p) => ({
        id: Number(p.id),
        title: p.title,
        type: p.type,
        image_url: p.imageUrl,
        package_ids: p.packageIds.map(Number),
        action_target: p.actionTarget,
        audience: p.audience,
        starts_at: p.startsAt?.toISOString() ?? null,
        ends_at: p.endsAt?.toISOString() ?? null,
        priority: p.priority,
        is_active: p.isActive,
        views: viewsOf.get(p.id) ?? 0,
      })),
      offer_packages: packages.map((p) => ({
        id: Number(p.id),
        coins: p.coins,
        price: Number(p.price),
        original_price: p.originalPrice ? Number(p.originalPrice) : null,
        is_active: p.isActive,
        per_user_limit: extraOf.get(p.id)?.perUserLimit ?? 1,
        items: parseOfferItems(extraOf.get(p.id)?.items),
        sold: soldOf.get(p.id) ?? 0,
      })),
    };
  }

  async adminUpdateSettings(input: Record<string, unknown>, actorId: bigint) {
    const k = POPUP_KEYS;
    const int = (key: string, min: number, max: number) => {
      const n = Number(input[key]);
      if (!Number.isInteger(n) || n < min || n > max) bad(`${key} must be a whole number ${min}–${max}`);
      return n;
    };
    const next = {
      [k.enabled]: input[k.enabled] === true || input[k.enabled] === 'true',
      [k.cooldownMinutes]: int(k.cooldownMinutes, 0, 7 * 24 * 60),
      [k.maxPerDay]: int(k.maxPerDay, 0, 50),
      [k.lowBalanceCoins]: int(k.lowBalanceCoins, 0, 1e12),
      [k.pauseAfterPurchaseHours]: int(k.pauseAfterPurchaseHours, 0, 24 * 30),
    };
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.adminSetting.findUnique({ where: { id: 1 } });
      const merged = { ...((row?.extraSettings as Record<string, unknown> | null) ?? {}), ...next };
      await tx.adminSetting.upsert({ where: { id: 1 }, create: { id: 1, extraSettings: merged }, update: { extraSettings: merged } });
    });
    clearAdminSettingsCache();
    this.logger.log(`Popup settings updated by admin ${actorId}`);
    return this.adminGet();
  }

  /** Create (no id) or update a popup. */
  async adminSavePopup(body: Record<string, unknown>, id?: bigint) {
    const type = String(body.type ?? '');
    if (!(POPUP_TYPES as readonly string[]).includes(type)) bad('type must be recharge_offer or image');
    const title = String(body.title ?? '').trim();
    if (!title || title.length > 120) bad('title is required (max 120 characters)');
    const audience = String(body.audience ?? 'all');
    if (!(POPUP_AUDIENCES as readonly string[]).includes(audience)) bad('unknown audience');
    const imageUrl = String(body.image_url ?? '').trim() || null;
    if (imageUrl && (!/^(https:\/\/|\/uploads\/)/.test(imageUrl) || imageUrl.length > 500)) bad('image_url must be an https link or an upload');
    if (type === 'image' && !imageUrl) bad('a picture popup needs image_url');
    const date = (v: unknown, name: string) => {
      if (v === null || v === undefined || v === '') return null;
      const d = new Date(String(v));
      return Number.isNaN(d.getTime()) ? bad(`${name} is not a date`) : d;
    };
    const startsAt = date(body.starts_at, 'starts_at');
    const endsAt = date(body.ends_at, 'ends_at');
    if (startsAt && endsAt && endsAt <= startsAt) bad('ends_at must be after starts_at');
    const priority = Number(body.priority ?? 0);
    if (!Number.isInteger(priority) || Math.abs(priority) > 1000) bad('priority must be a whole number −1000–1000');
    const raw = Array.isArray(body.package_ids) ? body.package_ids : [];
    if (raw.some((x) => !/^\d{1,18}$/.test(String(x)))) bad('package_ids must be ids');
    const packageIds = [...new Set(raw.map((x) => BigInt(String(x))))].slice(0, 3);
    if (type === 'recharge_offer') {
      if (packageIds.length === 0) bad('pick at least one offer package');
      const n = await this.prisma.coinPackage.count({ where: { id: { in: packageIds }, audience: OFFER } });
      if (n !== packageIds.length) bad('every package must be an offer package (audience "offer")');
    }
    const actionTarget = String(body.action_target ?? '').trim().slice(0, 64) || null;
    const data = {
      title,
      type,
      audience,
      imageUrl,
      packageIds: type === 'recharge_offer' ? packageIds : [],
      actionTarget: type === 'image' ? actionTarget : null,
      startsAt,
      endsAt,
      priority,
      isActive: body.is_active === true || body.is_active === 'true',
    };
    if (id) {
      const found = await this.prisma.appPopup.findUnique({ where: { id } });
      if (!found) throw new NotFoundException({ success: false, error: { code: 'NOT_FOUND', message: 'Popup not found' } });
      await this.prisma.appPopup.update({ where: { id }, data });
    } else await this.prisma.appPopup.create({ data });
    return this.adminGet();
  }

  async adminDeletePopup(id: bigint) {
    await this.prisma.appPopup.deleteMany({ where: { id } });
    return this.adminGet();
  }

  async adminSaveOfferPackage(packageId: bigint, body: Record<string, unknown>) {
    const pkg = await this.prisma.coinPackage.findUnique({ where: { id: packageId } });
    if (pkg?.audience !== OFFER) bad('Not an offer package (audience "offer")');
    const perUserLimit = Number(body.per_user_limit ?? 1);
    if (!Number.isInteger(perUserLimit) || perUserLimit < 1 || perUserLimit > 100) bad('per_user_limit must be 1–100');
    const items = parseOfferItems(body.items);
    if (Array.isArray(body.items) && items.length !== body.items.length) bad('each item needs type frame / entry_bar, an id and days');
    for (const i of items) {
      if (i.type === 'frame') {
        const f = await this.prisma.frame.findFirst({ where: { id: BigInt(i.id), isActive: true } });
        if (!f) bad(`frame ${i.id} does not exist or is off`);
        // Same rule as recharge rewards: frames from their own system would not show.
        if (NOT_GIVABLE_FRAMES.has((f!.category ?? '').toLowerCase())) bad('Reward, role, CP and SVIP frames cannot be given here');
      } else if (!(await this.prisma.entryBar.count({ where: { id: BigInt(i.id), isActive: true, svipLevel: 0 } })))
        bad(`entry bar ${i.id} does not exist, is off or is an SVIP bar`);
    }
    const json = items as unknown as Prisma.InputJsonValue;
    await this.prisma.offerPackage.upsert({
      where: { packageId },
      create: { packageId, perUserLimit, items: json },
      update: { perUserLimit, items: json },
    });
    return this.adminGet();
  }
}
