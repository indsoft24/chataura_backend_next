jest.mock('@nestjs/schedule', () => ({ Cron: () => () => undefined }));
jest.mock('../../common/fcm/fcm.service', () => ({ FcmService: class {} }));
jest.mock('../../common/prisma/prisma.service', () => ({ PrismaService: class {} }));
import { PrismaClient } from '@prisma/client';
import { LedgerService } from '../wallet/ledger.service';
import { LuckyBagService } from './lucky-bag.service';

// Needs a migrated throwaway DB: LUCKY_BAG_DB_TEST=1 DATABASE_URL=…/lbag_tmp npx jest lucky-bag.db
const run = process.env.LUCKY_BAG_DB_TEST ? describe : describe.skip;

run('lucky bag (real DB)', () => {
  const prisma = new PrismaClient();
  const events: string[] = [];
  const realtime = { publishRoomEvent: async (_r: string, e: { text: string }) => (events.push(e.text), true) };
  const svc = new LuckyBagService(prisma as never, new LedgerService(prisma as never), realtime as never, { announce: async () => undefined } as never);
  const tag = Date.now().toString().slice(-5);
  let n = 0;
  const newUser = async (coins = 0) =>
    (await prisma.user.create({ data: { password: 'x', displayId: `lb${tag}${n++}`, walletBalance: BigInt(coins) } })).id;
  const coins = async (u: bigint) => (await prisma.user.findUniqueOrThrow({ where: { id: u } })).walletBalance;
  const join = (roomId: string, userId: bigint) => prisma.roomMember.create({ data: { roomId, userId, isActive: true } });
  const code = async (p: Promise<unknown>) => {
    try {
      await p;
      return 'ok';
    } catch (e) {
      return (e as { response?: { error?: { code?: string } } }).response?.error?.code ?? String(e);
    }
  };
  let host: bigint;
  let roomId: string;

  beforeAll(async () => {
    await svc.setEnabled(true, 0n);
    host = await newUser(200_000);
    const room = await prisma.room.create({
      data: { displayId: `r${tag}`, title: 't', ownerId: host, hostId: host, agoraChannelName: `c${tag}` },
    });
    roomId = room.id;
    await join(roomId, host);
  });
  afterAll(() => prisma.$disconnect());

  it('full bag: claims pay 75–80%, rest goes back to the host, nothing is lost', async () => {
    const outsider = await newUser();
    expect(await code(svc.create(outsider, roomId, { coins: 10_000, slots: 3, minutes: 5 }))).toBe('NOT_IN_ROOM');

    const bag = await svc.create(host, roomId, { coins: 100_000, slots: 3, minutes: 5 });
    expect(await coins(host)).toBe(100_000n);
    expect(await code(svc.create(host, roomId, { coins: 10_000, slots: 3, minutes: 5 }))).toBe('ALREADY_OPEN');
    expect(await code(svc.claim(host, roomId))).toBe('OWN_BAG');
    expect(await code(svc.claim(outsider, roomId))).toBe('NOT_IN_ROOM');

    const users = [await newUser(), await newUser(), await newUser()];
    for (const u of users) await join(roomId, u);
    let paid = 0n;
    for (const u of users) paid += BigInt((await svc.claim(u, roomId)).coins);
    expect(await code(svc.claim(users[0], roomId))).toBe('NO_BAG'); // full = ended

    expect(paid).toBeGreaterThanOrEqual(75_000n);
    expect(paid).toBeLessThanOrEqual(80_000n);
    expect(await coins(host)).toBe(200_000n - paid);
    const done = await prisma.luckyBag.findUniqueOrThrow({ where: { id: bag.bag_id } });
    expect(done.endedAt).not.toBeNull();
    expect(done.refundCoins).toBe(100_000n - paid);
    expect(events.at(-1)).toContain('"state":"full"');
  });

  it('expired bag: unclaimed coins go back; one claim per person', async () => {
    const before = await coins(host);
    await svc.create(host, roomId, { coins: 10_000, slots: 5, minutes: 1 });
    const u = await newUser();
    await join(roomId, u);
    const got = BigInt((await svc.claim(u, roomId)).coins);
    expect(await code(svc.claim(u, roomId))).toBe('ALREADY_CLAIMED');
    await prisma.luckyBag.updateMany({ where: { roomId, endedAt: null }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await svc.sweep();
    expect(await coins(host)).toBe(before - got);
    expect(await coins(u)).toBe(got);
    expect(events.at(-1)).toContain('"state":"expired"');
    expect((await svc.state(u, roomId)).bag).toBeNull();
  });

  it('a plain member (no role) can put a bag', async () => {
    const guest = await newUser(10_000);
    await join(roomId, guest);
    await svc.create(guest, roomId, { coins: 10_000, slots: 1, minutes: 5 });
    expect(await coins(guest)).toBe(0n);
    const paid = BigInt((await svc.claim(host, roomId)).coins);
    expect(await coins(guest)).toBe(10_000n - paid);
  });

  it('refuses a bag bigger than the wallet', async () => {
    const poor = await newUser(500);
    await join(roomId, poor);
    expect(await code(svc.create(poor, roomId, { coins: 1_000, slots: 1, minutes: 5 }))).toBe('INSUFFICIENT_BALANCE');
  });

  it('creator tops up coins, people and time; others cannot; full bag still pays 75–80% of all coins', async () => {
    const before = await coins(host);
    await svc.create(host, roomId, { coins: 10_000, slots: 1, minutes: 5 });
    const other = await newUser(50_000);
    await join(roomId, other);
    expect(await code(svc.add(other, roomId, { slots: 1 }))).toBe('NOT_YOURS');
    expect(await code(svc.add(host, roomId, {}))).toBe('NOTHING_TO_ADD');
    expect(await code(svc.add(host, roomId, { minutes: 60 }))).toBe('BAD_MINUTES');
    const ev = await svc.add(host, roomId, { coins: 10_000, slots: 1, minutes: 5 });
    expect(ev.total_coins).toBe(20_000);
    expect(ev.slots).toBe(2);
    expect(ev.expires_at_ms - ev.now_ms).toBeGreaterThan(9 * 60_000);
    expect(await coins(host)).toBe(before - 20_000n);
    const a = await newUser();
    await join(roomId, a);
    const paid = BigInt((await svc.claim(other, roomId)).coins) + BigInt((await svc.claim(a, roomId)).coins);
    expect(paid).toBeGreaterThanOrEqual(15_000n);
    expect(paid).toBeLessThanOrEqual(16_000n);
    expect(await coins(host)).toBe(before - paid);
    expect(await code(svc.add(host, roomId, { slots: 1 }))).toBe('NO_BAG');
  });
});
