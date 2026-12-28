import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { RealtimeService } from '../../common/fcm/realtime.service';
import { RoomBannerService } from '../../common/fcm/room-banner.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { cachedAdminSettings, clearAdminSettingsCache } from '../../common/cache/admin-settings-cache';
import { LedgerService } from '../wallet/ledger.service';
import {
  LUCKY_BAG_ENABLED_KEY,
  LUCKY_BAG_GIFT_WINDOW_MS,
  LUCKY_BAG_SOON_MS,
  LuckyBagEvent,
  bagState,
  claimAmount,
  luckyBagCommand,
  payoutBudget,
  validateAdd,
  validateBag,
} from './lucky-bag.rules';

type Tx = Prisma.TransactionClient;
type Bag = Prisma.LuckyBagGetPayload<object>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(code: string, message: string): never {
  throw new BadRequestException({ success: false, error: { code, message } });
}

/**
 * Room Lucky Bag. Anyone in the room pays coins into a bag for N people and a time limit; people in the room tap it once each for a random share (more if they gifted in the room).
 * 20–25% always goes back to the creator, plus whatever is unclaimed when the time runs out.
 */
@Injectable()
export class LuckyBagService {
  private readonly logger = new Logger(LuckyBagService.name);
  // shortcut: in-process timers (lost on an API restart, so that bag just gets no 10-second banner); move to a queue if the API runs on several instances.
  private readonly soonTimers = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly realtime: RealtimeService,
    private readonly banner: RoomBannerService,
  ) {}

  async enabled(cached = false): Promise<boolean> {
    const row = cached
      ? await cachedAdminSettings(this.prisma)
      : await this.prisma.adminSetting.findUnique({ where: { id: 1 }, select: { extraSettings: true } });
    const v = (row?.extraSettings as Record<string, unknown> | null)?.[LUCKY_BAG_ENABLED_KEY];
    return v === true || v === 'true' || v === 1 || v === '1';
  }

  async setEnabled(on: boolean, actorId: bigint) {
    const current = await this.prisma.adminSetting.findUnique({ where: { id: 1 } });
    const extra = { ...((current?.extraSettings as Record<string, unknown>) ?? {}), [LUCKY_BAG_ENABLED_KEY]: on };
    await this.prisma.adminSetting.upsert({
      where: { id: 1 },
      create: { id: 1, extraSettings: extra },
      update: { extraSettings: extra },
    });
    clearAdminSettingsCache();
    this.logger.log(`Lucky Bag ${on ? 'enabled' : 'disabled'} by admin ${actorId}`);
    return { enabled: on };
  }

  /** The room's open bag (if any) and whether this user already took a share. */
  async state(userId: bigint, roomRef: string) {
    const roomId = await this.roomId(roomRef);
    const [enabled, bag] = await Promise.all([
      this.enabled(true),
      this.prisma.luckyBag.findFirst({ where: { roomId, endedAt: null, expiresAt: { gt: new Date() } } }),
    ]);
    if (!bag) return { enabled, bag: null, my_claim: null };
    const mine = await this.prisma.luckyBagClaim.findUnique({
      where: { bagId_userId: { bagId: bag.id, userId } },
      select: { coins: true },
    });
    return { enabled, bag: await this.event(bag), my_claim: mine ? Number(mine.coins) : null };
  }

  async create(userId: bigint, roomRef: string, body: { coins?: unknown; slots?: unknown; minutes?: unknown }) {
    if (!(await this.enabled())) fail('DISABLED', 'Lucky Bag is not available yet');
    const input = { coins: Number(body.coins), slots: Number(body.slots), minutes: Number(body.minutes) };
    const bad = validateBag(input);
    if (bad) fail(bad, 'Check the coins, people and time');
    const roomId = await this.roomId(roomRef);
    const id = randomUUID();
    const total = BigInt(input.coins);
    const { bag, expired, wallet } = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, roomId);
      await this.assertInRoom(tx, roomId, userId);
      const open = await tx.luckyBag.findFirst({ where: { roomId, endedAt: null } });
      let expired: Bag | null = null;
      if (open) {
        if (open.expiresAt > new Date()) fail('ALREADY_OPEN', 'A Lucky Bag is already open in this room');
        expired = await this.close(tx, open); // timed out, the minute sweep just has not run yet
      }
      let wallet: bigint;
      try {
        ({ after: wallet } = await this.ledger.debitCoins(tx, userId, total, 'LUCKY_BAG', 'Lucky Bag', `lucky_bag_${id}`, null, {
          source: 'lucky_bag',
          currency: 'coins',
          room_id: roomId,
          bag_id: id,
        }));
      } catch (e) {
        if ((e as { code?: string }).code === 'INSUFFICIENT_BALANCE') fail('INSUFFICIENT_BALANCE', 'Not enough coins');
        throw e;
      }
      const bag = await tx.luckyBag.create({
        data: {
          id,
          roomId,
          creatorId: userId,
          totalCoins: total,
          slots: input.slots,
          payoutBudget: payoutBudget(total, Math.random()),
          expiresAt: new Date(Date.now() + input.minutes * 60_000),
        },
      });
      return { bag, expired, wallet };
    });
    if (expired) await this.announce(expired);
    void this.banner.announce(roomId, {
      kind: 'lucky_bag',
      coins: input.coins,
      userId,
      expiresAtMs: bag.expiresAt.getTime(),
    });
    this.scheduleSoon(bag);
    return { ...(await this.announce(bag)), wallet_balance: Number(wallet) };
  }

  /** 10 seconds before the end: a second banner "bursting soon, come tap" for people outside the room. */
  private scheduleSoon(bag: Bag) {
    const old = this.soonTimers.get(bag.id);
    if (old) clearTimeout(old);
    // End the bag right at its time instead of waiting for the minute cron (up to 60 s of "0"). shortcut: in-process timer, the cron stays as the safety net.
    const end = setTimeout(() => void this.sweep(), Math.max(0, bag.expiresAt.getTime() - Date.now()) + 300);
    end.unref();
    const wait = bag.expiresAt.getTime() - Date.now() - LUCKY_BAG_SOON_MS;
    if (wait <= 0) return;
    const t = setTimeout(() => {
      this.soonTimers.delete(bag.id);
      void this.prisma.luckyBag.findUnique({ where: { id: bag.id } }).then((cur) => {
        if (!cur || cur.endedAt || cur.claimCount >= cur.slots || cur.expiresAt.getTime() - Date.now() > LUCKY_BAG_SOON_MS + 2_000) return;
        void this.banner.announce(cur.roomId, { kind: 'lucky_bag_soon', coins: Number(cur.totalCoins), userId: cur.creatorId, expiresAtMs: cur.expiresAt.getTime() });
      }).catch(() => undefined);
    }, wait);
    t.unref();
    this.soonTimers.set(bag.id, t);
  }

  /** The creator adds coins, people and / or time to their open bag. Nothing can be taken out. */
  async add(userId: bigint, roomRef: string, body: { coins?: unknown; slots?: unknown; minutes?: unknown }) {
    if (!(await this.enabled())) fail('DISABLED', 'Lucky Bag is not available yet');
    const input = { coins: Number(body.coins ?? 0), slots: Number(body.slots ?? 0), minutes: Number(body.minutes ?? 0) };
    const roomId = await this.roomId(roomRef);
    const { bag, wallet } = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, roomId);
      const bag = await tx.luckyBag.findFirst({ where: { roomId, endedAt: null } });
      const msLeft = bag ? bag.expiresAt.getTime() - Date.now() : 0;
      if (!bag || msLeft <= 0) {
        throw new NotFoundException({ success: false, error: { code: 'NO_BAG', message: 'The Lucky Bag is gone' } });
      }
      if (bag.creatorId !== userId) {
        throw new ForbiddenException({ success: false, error: { code: 'NOT_YOURS', message: 'Only the person who put the bag can change it' } });
      }
      const bad = validateAdd(bag, input, msLeft);
      if (bad) fail(bad, 'Check the coins, people and time');
      let wallet: bigint | null = null;
      if (input.coins > 0) {
        try {
          ({ after: wallet } = await this.ledger.debitCoins(
            tx, userId, BigInt(input.coins), 'LUCKY_BAG', 'Lucky Bag top-up', `lucky_bag_add_${bag.id}_${randomUUID()}`, null,
            { source: 'lucky_bag', currency: 'coins', room_id: roomId, bag_id: bag.id },
          ));
        } catch (e) {
          if ((e as { code?: string }).code === 'INSUFFICIENT_BALANCE') fail('INSUFFICIENT_BALANCE', 'Not enough coins');
          throw e;
        }
      }
      const updated = await tx.luckyBag.update({
        where: { id: bag.id },
        data: {
          totalCoins: { increment: BigInt(input.coins) },
          payoutBudget: { increment: input.coins > 0 ? payoutBudget(BigInt(input.coins), Math.random()) : 0n },
          slots: { increment: input.slots },
          expiresAt: new Date(bag.expiresAt.getTime() + input.minutes * 60_000),
        },
      });
      return { bag: updated, wallet };
    });
    this.scheduleSoon(bag);
    return { ...(await this.announce(bag)), wallet_balance: wallet == null ? null : Number(wallet) };
  }

  async claim(userId: bigint, roomRef: string) {
    const roomId = await this.roomId(roomRef);
    const res = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, roomId);
      const bag = await tx.luckyBag.findFirst({ where: { roomId, endedAt: null } });
      if (!bag || bag.expiresAt <= new Date()) {
        throw new NotFoundException({ success: false, error: { code: 'NO_BAG', message: 'The Lucky Bag is gone' } });
      }
      if (bag.creatorId === userId) fail('OWN_BAG', 'You cannot open your own Lucky Bag');
      const member = await tx.roomMember.findFirst({ where: { roomId, userId, isActive: true }, select: { id: true } });
      if (!member) fail('NOT_IN_ROOM', 'Join the room to open the Lucky Bag');
      const already = await tx.luckyBagClaim.findUnique({ where: { bagId_userId: { bagId: bag.id, userId } } });
      if (already) fail('ALREADY_CLAIMED', 'You already opened this Lucky Bag');

      const gift = await this.giftCoins(tx, userId, roomId);
      const coins = claimAmount(bag.payoutBudget - bag.paidCoins, bag.slots - bag.claimCount, gift, Math.random());
      await tx.luckyBagClaim.create({ data: { bagId: bag.id, userId, coins, giftCoins: gift } });
      let wallet: bigint | null = null;
      if (coins > 0n) {
        wallet = await this.ledger.creditCoins(tx, userId, coins, 'LUCKY_BAG_REWARD', 'Lucky Bag', `lucky_bag_claim_${bag.id}_${userId}`, null, {
          source: 'lucky_bag',
          currency: 'coins',
          room_id: roomId,
          bag_id: bag.id,
        });
      }
      let updated = await tx.luckyBag.update({
        where: { id: bag.id },
        data: { paidCoins: { increment: coins }, claimCount: { increment: 1 } },
      });
      if (updated.claimCount >= updated.slots) updated = await this.close(tx, updated);
      return { bag: updated, coins, wallet };
    });
    const claimer = await this.prisma.user.findUnique({ where: { id: userId }, select: { displayName: true, name: true } });
    const event = await this.announce(res.bag, {
      claimer_id: Number(userId),
      claimer_name: claimer?.displayName || claimer?.name || '',
      claim_coins: Number(res.coins),
    });
    return { coins: Number(res.coins), bag: event, wallet_balance: res.wallet == null ? null : Number(res.wallet) };
  }

  /** Ends timed-out bags and gives the unclaimed coins back. */
  @Cron('* * * * *')
  async sweep() {
    try {
      const due = await this.prisma.luckyBag.findMany({
        where: { endedAt: null, expiresAt: { lte: new Date() } },
        select: { id: true, roomId: true },
      });
      for (const d of due) {
        const bag = await this.prisma.$transaction(async (tx) => {
          await this.lock(tx, d.roomId);
          const cur = await tx.luckyBag.findUnique({ where: { id: d.id } });
          return cur && !cur.endedAt ? this.close(tx, cur) : null;
        });
        if (bag) await this.announce(bag);
      }
    } catch (e) {
      this.logger.warn(`sweep failed: ${String(e)}`);
    }
  }

  /** Marks the bag ended and refunds the creator what was not paid out. */
  private async close(tx: Tx, bag: Bag): Promise<Bag> {
    const refund = bag.totalCoins - bag.paidCoins;
    if (refund > 0n) {
      await this.ledger.creditCoins(tx, bag.creatorId, refund, 'LUCKY_BAG_REFUND', 'Lucky Bag refund', `lucky_bag_refund_${bag.id}`, null, {
        source: 'lucky_bag',
        currency: 'coins',
        room_id: bag.roomId,
        bag_id: bag.id,
      });
    }
    return tx.luckyBag.update({ where: { id: bag.id }, data: { endedAt: new Date(), refundCoins: refund } });
  }

  /** Coins this user gifted in the room in the last 24 h. */
  private async giftCoins(tx: Tx, userId: bigint, roomId: string): Promise<bigint> {
    const since = new Date(Date.now() - LUCKY_BAG_GIFT_WINDOW_MS);
    const rows = await tx.$queryRaw<{ s: bigint | null }[]>`
      SELECT SUM(-coin_amount)::bigint AS s FROM coin_transactions
      WHERE user_id = ${userId} AND type = 'GIFT' AND created_at >= ${since} AND meta->>'room_id' = ${roomId}`;
    const s = rows[0]?.s ?? 0n;
    return s > 0n ? s : 0n;
  }

  private async winners(bagId: string): Promise<NonNullable<LuckyBagEvent['winners']>> {
    const claims = await this.prisma.luckyBagClaim.findMany({ where: { bagId }, orderBy: { coins: 'desc' }, take: 200 });
    const users = await this.prisma.user.findMany({
      where: { id: { in: claims.map((c) => c.userId) } },
      select: { id: true, displayName: true, name: true, avatarUrl: true },
    });
    const byId = new Map(users.map((u) => [u.id, u]));
    return claims.map((c) => {
      const u = byId.get(c.userId);
      return { id: Number(c.userId), name: u?.displayName || u?.name || '', avatar: u?.avatarUrl ?? null, coins: Number(c.coins) };
    });
  }

  private async event(bag: Bag, extra: Partial<LuckyBagEvent> = {}): Promise<LuckyBagEvent> {
    const winners = bag.endedAt && bag.claimCount > 0 ? await this.winners(bag.id) : undefined;
    const u = await this.prisma.user.findUnique({
      where: { id: bag.creatorId },
      select: { displayName: true, name: true, avatarUrl: true },
    });
    return {
      bag_id: bag.id,
      state: bagState(bag),
      creator_id: Number(bag.creatorId),
      creator_name: u?.displayName || u?.name || '',
      creator_avatar: u?.avatarUrl ?? null,
      total_coins: Number(bag.totalCoins),
      slots: bag.slots,
      claim_count: bag.claimCount,
      expires_at_ms: bag.expiresAt.getTime(),
      now_ms: Date.now(),
      ...(winners ? { winners } : {}),
      ...extra,
    };
  }

  /** Tells the room after the commit; a Firebase outage only hides the live update, the API stays right. */
  private async announce(bag: Bag, extra: Partial<LuckyBagEvent> = {}) {
    const ev = await this.event(bag, extra);
    await this.realtime.publishRoomEvent(bag.roomId, { text: luckyBagCommand(ev) }).catch(() => false);
    return ev;
  }

  /** Anyone who is in the room may put a bag. */
  private async assertInRoom(tx: Tx, roomId: string, userId: bigint) {
    const member = await tx.roomMember.findFirst({ where: { roomId, userId, isActive: true }, select: { id: true } });
    if (!member) fail('NOT_IN_ROOM', 'Join the room to put a Lucky Bag');
  }

  private async roomId(ref: string): Promise<string> {
    const room = await this.prisma.room.findFirst({
      where: UUID_RE.test(ref) ? { id: ref } : { displayId: ref },
      select: { id: true },
    });
    if (!room) throw new NotFoundException({ success: false, error: { code: 'NOT_FOUND', message: 'Room not found' } });
    return room.id;
  }

  private async lock(tx: Tx, roomId: string) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`lbag_${roomId}`}))`;
  }
}
