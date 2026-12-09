jest.mock('@nestjs/schedule', () => ({ Cron: () => () => undefined }));
jest.mock('../../common/fcm/fcm.service', () => ({ FcmService: class {} }));
jest.mock('../../common/prisma/prisma.service', () => ({
  PrismaService: class {},
}));
import { PrismaClient } from '@prisma/client';
import { addReferralLink } from '../user/referral-tree';
import { CashCardService } from './cash-card.service';

// Needs a migrated throwaway DB: REFERRAL_DB_TEST=1 DATABASE_URL=…/referral_tmp npx jest cash-card.db
const run = process.env.REFERRAL_DB_TEST ? describe : describe.skip;

run('cash card earning + expiry (real DB)', () => {
  const prisma = new PrismaClient();
  const pushes: { userId: bigint; body: string }[] = [];
  const fcm = {
    sendUserNotification: async (p: { userId: bigint; body: string }) =>
      void pushes.push(p),
  };
  const svc = new CashCardService(prisma as never, fcm as never);
  const tag = Date.now().toString().slice(-6);
  let n = 0;
  const start = new Date(Date.now() - 60_000);
  const chain: bigint[] = []; // chain[0] top … chain[10] = payer
  let payer = 0n;
  let seller = 0n;

  const newUser = async (role: 'user' | 'seller' = 'user') =>
    (
      await prisma.user.create({
        data: { password: 'x', displayId: `cc${tag}_${n++}`, role },
      })
    ).id;
  const setSettings = (extra: Record<string, string | boolean>) =>
    prisma.adminSetting.upsert({
      where: { id: 1 },
      create: { id: 1, extraSettings: extra },
      update: { extraSettings: extra },
    });
  const on = {
    cash_card_enabled: true,
    cash_card_start_at: start.toISOString(),
  };
  const razorpay = async (
    userId: bigint,
    inr: number,
    source: 'RAZORPAY' | 'MOCK' = 'RAZORPAY',
  ) => {
    const pay = `pay_${tag}_${n++}`;
    await prisma.coinPurchaseTransaction.create({
      data: {
        userId,
        amountMinor: inr * 100,
        currency: 'INR',
        coinsCredited: inr * 50_000,
        status: 'success',
        paymentSource: source,
        razorpayPaymentId: pay,
      },
    });
    return prisma.coinTransaction.create({
      data: {
        userId,
        type: 'RECHARGE',
        coinAmount: BigInt(inr * 50_000),
        referenceId: pay,
      },
    });
  };
  const fromSeller = (from: bigint, to: bigint, coins: bigint) =>
    prisma.coinTransaction.create({
      data: {
        userId: to,
        type: 'SELLER_TRANSFER',
        coinAmount: coins,
        referenceId: `from_${tag}_${n++}`,
        meta: { sender_id: Number(from) },
      },
    });
  const bal = async (u: bigint) =>
    (await prisma.cashCardWallet.findUnique({ where: { userId: u } }))
      ?.balancePaise ?? 0n;
  const source = (txId: bigint) =>
    prisma.cashCardSource.findUnique({ where: { coinTransactionId: txId } });

  beforeAll(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE cash_card_wallets, cash_card_ledger, cash_card_sources, cash_card_cursor',
    );
    await setSettings(on);
    for (let i = 0; i <= 10; i++) chain.push(await newUser());
    for (let i = 1; i <= 10; i++)
      await prisma.$transaction((tx) =>
        addReferralLink(tx, chain[i], chain[i - 1]),
      );
    payer = chain[10];
    seller = await newUser('seller');
    expect(await svc.runEarnBatch()).toBe(0); // first run only places the cursor
  });
  afterAll(() => prisma.$disconnect());

  it('Rs 500 Razorpay recharge: level 1 gets Rs 10, levels 2-8 Rs 5, levels 9-10 nothing', async () => {
    const t = await razorpay(payer, 500);
    expect(await svc.runEarnBatch()).toBe(1);
    expect(await bal(chain[9])).toBe(1000n); // level 1
    for (let lvl = 2; lvl <= 8; lvl++)
      expect(await bal(chain[10 - lvl])).toBe(500n);
    expect(await bal(chain[1])).toBe(0n); // level 9
    expect(await bal(chain[0])).toBe(0n); // level 10
    const src = await source(t.id);
    expect(src?.status).toBe('paid');
    expect(src?.paidPaise).toBe(4500n); // 9% of Rs 500

    const w = await prisma.cashCardWallet.findUnique({
      where: { userId: chain[9] },
    });
    const days = (w!.expiresAt!.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.99);
    expect(days).toBeLessThanOrEqual(7);

    // Running again (or a second server) never pays twice.
    expect(await svc.runEarnBatch()).toBe(0);
    await svc.processRecharge(
      {
        id: t.id,
        userId: payer,
        type: 'RECHARGE',
        coinAmount: t.coinAmount,
        referenceId: t.referenceId,
        meta: null,
      },
      await svc.settings(),
    );
    expect(await bal(chain[9])).toBe(1000n);
  });

  it('a second card in the same cycle keeps the first expiry date', async () => {
    const before = (await prisma.cashCardWallet.findUnique({
      where: { userId: chain[9] },
    }))!.expiresAt;
    await razorpay(payer, 100);
    await svc.runEarnBatch();
    const w = await prisma.cashCardWallet.findUnique({
      where: { userId: chain[9] },
    });
    expect(w!.balancePaise).toBe(1200n);
    expect(w!.expiresAt).toEqual(before);
  });

  it('5M coins from a seller count as Rs 100; from a non-seller, or fake money, nothing', async () => {
    const before = await bal(chain[9]);
    const t = await fromSeller(seller, payer, 5_000_000n);
    const notSeller = await fromSeller(chain[3], payer, 5_000_000n);
    const mock = await razorpay(payer, 1000, 'MOCK');
    await svc.runEarnBatch();
    expect(await bal(chain[9])).toBe(before + 200n);
    expect((await source(t.id))?.amountPaise).toBe(10_000n);
    expect((await source(notSeller.id))?.skipReason).toBe('not_seller');
    expect((await source(mock.id))?.skipReason).toBe('not_razorpay');
  });

  it("suspended people and anyone on the payer's phone are skipped; the rest still get paid", async () => {
    await prisma.user.update({
      where: { id: chain[8] },
      data: { isSuspended: true },
    }); // level 2
    await prisma.authDevice.createMany({
      data: [
        { deviceId: `dev_${tag}`, userId: payer },
        { deviceId: `dev_${tag}`, userId: chain[7] }, // level 3, same phone
      ],
    });
    const [b8, b7, b6] = [
      await bal(chain[8]),
      await bal(chain[7]),
      await bal(chain[6]),
    ];
    await razorpay(payer, 100);
    await svc.runEarnBatch();
    expect(await bal(chain[8])).toBe(b8);
    expect(await bal(chain[7])).toBe(b7);
    expect(await bal(chain[6])).toBe(b6 + 100n);
    await prisma.user.update({
      where: { id: chain[8] },
      data: { isSuspended: false },
    });
  });

  it('a user without an inviter in the tree pays nobody', async () => {
    const t = await razorpay(chain[0], 500);
    await svc.runEarnBatch();
    expect((await source(t.id))?.skipReason).toBe('no_upline');
  });

  it('after 7 days the whole balance goes to 0, and the next card starts a new clock', async () => {
    const u = chain[9];
    const amount = await bal(u);
    await prisma.cashCardWallet.update({
      where: { userId: u },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect(await svc.runExpirySweep()).toBeGreaterThanOrEqual(1);
    expect(await bal(u)).toBe(0n);
    const exp = await prisma.cashCardLedger.findFirst({
      where: { userId: u, kind: 'EXPIRE' },
    });
    expect(exp?.amountPaise).toBe(-amount);

    await razorpay(payer, 100);
    await svc.runEarnBatch();
    const w = await prisma.cashCardWallet.findUnique({ where: { userId: u } });
    expect(w!.balancePaise).toBe(200n);
    expect(w!.expiresAt!.getTime()).toBeGreaterThan(
      Date.now() + 6.9 * 86_400_000,
    );
  });

  it('a seller in the upline earns with no expiry', async () => {
    const s2 = await newUser('seller');
    const child = await newUser();
    await prisma.$transaction((tx) => addReferralLink(tx, child, s2));
    await razorpay(child, 500);
    await svc.runEarnBatch();
    const w = await prisma.cashCardWallet.findUnique({ where: { userId: s2 } });
    expect(w!.balancePaise).toBe(1000n);
    expect(w!.expiresAt).toBeNull();
  });

  it('one push about a day before a balance worth redeeming expires', async () => {
    const u = chain[9];
    await prisma.cashCardWallet.update({
      where: { userId: u },
      data: {
        balancePaise: 15_000n,
        expiresAt: new Date(Date.now() + 12 * 3_600_000),
        expiryWarnedAt: null,
      },
    });
    pushes.length = 0;
    await svc.runExpiryWarnings();
    await svc.runExpiryWarnings();
    expect(pushes.filter((p) => p.userId === u)).toHaveLength(1);
  });

  it('recharges made while the switch is off are never paid, even after switching on', async () => {
    await setSettings({ ...on, cash_card_enabled: false });
    const t = await razorpay(payer, 500);
    await svc.runEarnBatch();
    await setSettings(on);
    await svc.runEarnBatch();
    expect(await source(t.id)).toBeNull();
    const t2 = await razorpay(payer, 100);
    await svc.runEarnBatch();
    expect((await source(t2.id))?.status).toBe('paid');
  });

  it('every wallet balance equals the sum of its history', async () => {
    const bad = await prisma.$queryRaw<unknown[]>`
      SELECT w.user_id FROM cash_card_wallets w
        LEFT JOIN (SELECT user_id, SUM(amount_paise) s FROM cash_card_ledger GROUP BY user_id) l USING (user_id)
       WHERE w.balance_paise <> COALESCE(l.s, 0)
         AND w.user_id <> ${chain[9]}`; // chain[9] was set by hand in the push test
    expect(bad).toEqual([]);
  });
});
