jest.mock('@nestjs/schedule', () => ({ Cron: () => () => undefined }));
jest.mock('../../common/fcm/fcm.service', () => ({ FcmService: class {} }));
jest.mock('../../common/prisma/prisma.service', () => ({
  PrismaService: class {},
}));
import { PrismaClient } from '@prisma/client';
import { LedgerService } from '../wallet/ledger.service';
import { addReferralLink } from '../user/referral-tree';
import { CashCardAdminService } from './cash-card-admin.service';
import { CashCardService } from './cash-card.service';

// Needs a migrated throwaway DB: REFERRAL_DB_TEST=1 DATABASE_URL=…/referral_tmp npx jest cash-card-admin.db
const run = process.env.REFERRAL_DB_TEST ? describe : describe.skip;

run('cash card admin fixes (real DB)', () => {
  const prisma = new PrismaClient();
  const fcm = { sendUserNotification: async () => undefined };
  const cards = new CashCardService(prisma as never, fcm as never);
  const admin = new CashCardAdminService(
    prisma as never,
    cards,
    new LedgerService(prisma as never),
    fcm as never,
  );
  const tag = Date.now().toString().slice(-6);
  let n = 0;
  const start = new Date(Date.now() - 60_000);
  const ceo = { id: 0n, role: 'admin', staffBadgeType: 'ceo' } as never;
  const boss = { id: 0n, role: 'admin', staffBadgeType: 'superadmin' } as never;

  const newUser = async (role: 'user' | 'seller' = 'user') =>
    (
      await prisma.user.create({
        data: { password: 'x', displayId: `cz${tag}_${n++}`, role },
      })
    ).id;
  const bal = async (u: bigint) =>
    (await prisma.cashCardWallet.findUnique({ where: { userId: u } }))
      ?.balancePaise ?? 0n;
  const rid = () => `req_${tag}_${n++}`;
  const code = async (p: Promise<unknown>) => {
    try {
      await p;
      return 'ok';
    } catch (e) {
      return (
        (e as { response?: { error?: { code?: string } } }).response?.error
          ?.code ?? String(e)
      );
    }
  };
  const settings = {
    cash_card_enabled: true,
    cash_card_start_at: start.toISOString(),
    cash_card_admin_big_inr: '5000',
  };

  beforeAll(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE cash_card_wallets, cash_card_ledger, cash_card_sources, cash_card_cursor, cash_card_settings_log',
    );
    await prisma.adminSetting.upsert({
      where: { id: 1 },
      create: { id: 1, extraSettings: settings },
      update: { extraSettings: settings },
    });
    (ceo as { id: bigint }).id = await newUser();
    (boss as { id: bigint }).id = await newUser();
    expect(await cards.runEarnBatch()).toBe(0);
  });
  afterAll(() => prisma.$disconnect());

  it('refund: alert shows, preview matches, reverse takes back what is left and records the shortfall', async () => {
    const [top, mid, payer] = [
      await newUser(),
      await newUser(),
      await newUser(),
    ];
    await prisma.$transaction((tx) => addReferralLink(tx, mid, top));
    await prisma.$transaction((tx) => addReferralLink(tx, payer, mid));
    const pay = `pay_${tag}_${n++}`;
    await prisma.coinPurchaseTransaction.create({
      data: {
        userId: payer,
        amountMinor: 100_000,
        currency: 'INR',
        coinsCredited: 50_000_000,
        status: 'success',
        paymentSource: 'RAZORPAY',
        razorpayPaymentId: pay,
      },
    });
    await prisma.coinTransaction.create({
      data: {
        userId: payer,
        type: 'RECHARGE',
        coinAmount: 50_000_000n,
        referenceId: pay,
      },
    });
    await cards.runEarnBatch();
    expect(await bal(mid)).toBe(2_000n); // Rs 1,000 → 2%
    expect(await bal(top)).toBe(1_000n); // 1%

    // top spent part of it already (admin takes Rs 6 off by hand).
    await admin.adjust(ceo, {
      user_id: String(top),
      amount_paise: '-600',
      confirm_amount_paise: '-600',
      reason: 'test spend',
      request_id: rid(),
    });
    await prisma.coinPurchaseTransaction.updateMany({
      where: { razorpayPaymentId: pay },
      data: { gatewayStatus: 'refunded' },
    });

    const dash = (await admin.dashboard()).data;
    const alert = dash.alerts.refunded.find((a) => a.payment_id === pay);
    expect(alert).toBeTruthy();

    const prev = (await admin.reverse(ceo, alert!.source_id, { preview: true }))
      .data;
    expect(prev.totals).toEqual({
      earned_paise: 3_000,
      take_paise: 2_400,
      shortfall_paise: 600,
    });
    expect(await bal(mid)).toBe(2_000n); // preview writes nothing

    expect(
      await code(admin.reverse(ceo, alert!.source_id, { reason: 'no' })),
    ).toBe('REASON_REQUIRED');
    const done = (
      await admin.reverse(ceo, alert!.source_id, { reason: 'Razorpay refund' })
    ).data as { taken_paise: number; shortfall_paise: number };
    expect(done.taken_paise).toBe(2_400);
    expect(done.shortfall_paise).toBe(600);
    expect(await bal(mid)).toBe(0n);
    expect(await bal(top)).toBe(0n);
    expect(
      await code(
        admin.reverse(ceo, alert!.source_id, { reason: 'Razorpay refund' }),
      ),
    ).toBe('ALREADY_REVERSED');

    const after = (await admin.dashboard()).data.alerts;
    expect(after.refunded.find((a) => a.payment_id === pay)).toBeUndefined();
    expect(
      after.shortfalls.find((a) => a.source_id === alert!.source_id)
        ?.shortfall_paise,
    ).toBe(600);

    // The same recharge is found by payment id and by "src:<source id>" (history link).
    const byPay = (await admin.source(pay)).data;
    const bySrc = (await admin.source(`src:${alert!.source_id}`)).data;
    expect(bySrc.transaction.id).toBe(byPay.transaction.id);
    expect(bySrc.source?.status).toBe('reversed');
  });

  it('a recharge already refunded when the worker sees it pays nobody', async () => {
    const [top, payer] = [await newUser(), await newUser()];
    await prisma.$transaction((tx) => addReferralLink(tx, payer, top));
    const pay = `pay_${tag}_${n++}`;
    await prisma.coinPurchaseTransaction.create({
      data: {
        userId: payer,
        amountMinor: 50_000,
        currency: 'INR',
        coinsCredited: 1,
        status: 'success',
        paymentSource: 'RAZORPAY',
        razorpayPaymentId: pay,
        gatewayStatus: 'refunded',
      },
    });
    const t = await prisma.coinTransaction.create({
      data: {
        userId: payer,
        type: 'RECHARGE',
        coinAmount: 1n,
        referenceId: pay,
      },
    });
    await cards.runEarnBatch();
    expect(
      (
        await prisma.cashCardSource.findUnique({
          where: { coinTransactionId: t.id },
        })
      )?.skipReason,
    ).toBe('refunded');
    expect(await bal(top)).toBe(0n);
  });

  it('manual adjust: preview, retype check, no going below 0, big amounts need superadmin, replay-safe', async () => {
    const u = await newUser();
    const prev = (
      await admin.adjust(ceo, {
        user_id: String(u),
        amount_paise: '25000',
        preview: true,
      })
    ).data;
    expect(prev).toMatchObject({
      before_paise: 0,
      after_paise: 25_000,
      starts_new_clock: true,
    });
    expect(await bal(u)).toBe(0n);

    expect(
      await code(
        admin.adjust(ceo, {
          user_id: String(u),
          amount_paise: '25000',
          confirm_amount_paise: '2500',
          reason: 'dispute fix',
          request_id: rid(),
        }),
      ),
    ).toBe('CONFIRM_MISMATCH');
    const req = rid();
    const body = {
      user_id: String(u),
      amount_paise: '25000',
      confirm_amount_paise: '25000',
      reason: 'dispute fix',
      request_id: req,
    };
    await admin.adjust(ceo, body);
    await admin.adjust(ceo, body); // double click
    expect(await bal(u)).toBe(25_000n);
    const w = await prisma.cashCardWallet.findUnique({ where: { userId: u } });
    expect(w?.expiresAt).not.toBeNull();

    expect(
      await code(
        admin.adjust(ceo, {
          user_id: String(u),
          amount_paise: '-30000',
          preview: true,
        }),
      ),
    ).toBe('INSUFFICIENT_BALANCE');
    const big = {
      user_id: String(u),
      amount_paise: '600000',
      confirm_amount_paise: '600000',
      reason: 'big one',
      request_id: rid(),
    };
    expect(await code(admin.adjust(ceo, big))).toBe('NEEDS_SUPERADMIN');
    expect(await code(admin.adjust(boss, big))).toBe('ok');

    const row = await prisma.cashCardLedger.findFirst({
      where: { userId: u, referenceId: `adjust:${req}` },
    });
    expect(row).toMatchObject({
      kind: 'ADMIN_ADJUST',
      adminId: (ceo as { id: bigint }).id,
      reason: 'dispute fix',
    });
  });

  it('seller settle: Rs 2,500 → 125M coins, card goes down, retype checked', async () => {
    const seller = await newUser('seller');
    await prisma.$transaction((tx) =>
      cards.credit(tx, {
        userId: seller,
        amountPaise: 300_000n,
        kind: 'FROM_USER',
        referenceId: `t:${n++}`,
        isSeller: true,
        validDays: 7,
      }),
    );
    const list = (await admin.sellers({})).data.items;
    expect(
      list.find((x) => x.seller?.id === Number(seller))?.balance_paise,
    ).toBe(300_000);

    const prev = (
      await admin.settle(ceo, {
        seller_id: String(seller),
        amount_paise: '250000',
        preview: true,
      })
    ).data;
    expect(prev).toMatchObject({ coins: 125_000_000, after_paise: 50_000 });
    expect(
      await code(
        admin.settle(ceo, {
          seller_id: String(seller),
          amount_paise: '400000',
          preview: true,
        }),
      ),
    ).toBe('INSUFFICIENT_BALANCE');
    const req = rid();
    await admin.settle(ceo, {
      seller_id: String(seller),
      amount_paise: '250000',
      confirm_amount_paise: '250000',
      request_id: req,
    });
    await admin.settle(ceo, {
      seller_id: String(seller),
      amount_paise: '250000',
      confirm_amount_paise: '250000',
      request_id: req,
    });
    expect(await bal(seller)).toBe(50_000n);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: seller } }))
        .walletBalance,
    ).toBe(125_000_000n);
    const coinTx = await prisma.coinTransaction.findFirstOrThrow({
      where: { userId: seller },
      orderBy: { id: 'desc' },
    });
    expect(coinTx.type).toBe('CASH_CARD_SETTLE'); // not a recharge: pays no upline
  });

  it('settings: start date needed to switch on, locked while on, too-high rates refused, every change logged', async () => {
    const actor = boss;
    await prisma.adminSetting.update({
      where: { id: 1 },
      data: { extraSettings: {} },
    });
    expect(
      await code(
        admin.updateSettings(actor, { settings: { cash_card_enabled: true } }),
      ),
    ).toBe('START_REQUIRED');
    await admin.updateSettings(actor, {
      settings: {
        cash_card_enabled: true,
        cash_card_start_at: start.toISOString(),
      },
    });
    expect(
      await code(
        admin.updateSettings(actor, {
          settings: { cash_card_start_at: new Date().toISOString() },
        }),
      ),
    ).toBe('START_LOCKED');
    expect(
      await code(
        admin.updateSettings(actor, { settings: { cash_card_other_pct: 5 } }),
      ),
    ).toBe('TOO_HIGH');
    const r = (
      await admin.updateSettings(actor, {
        settings: { cash_card_level1_pct: '3' },
      })
    ).data;
    expect(r.settings.cash_card_level1_pct).toBe(3);
    expect(r.log[0].after).toMatchObject({ cash_card_level1_pct: 3 });
    expect(r.log[0].before).toMatchObject({ cash_card_level1_pct: 2 });
  });

  it('ledger list + CSV, and wallet = ledger sum everywhere', async () => {
    const list = (await admin.ledgerList({ kind: 'REVERSE' })).data;
    expect(list.items.length).toBeGreaterThan(0);
    expect(list.items[0].admin).toBeTruthy();
    const csv = (await admin.ledgerCsv({ admin_only: 'true' })).data.csv;
    expect(csv.split('\n')[0]).toContain('amount_inr');
    expect(csv).toContain('dispute fix');
    expect((await admin.dashboard()).data.alerts.broken_wallets).toBe(0);
  });
});
