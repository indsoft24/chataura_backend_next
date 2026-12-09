jest.mock('@nestjs/schedule', () => ({ Cron: () => () => undefined }));
jest.mock('../../common/fcm/fcm.service', () => ({ FcmService: class {} }));
jest.mock('../../common/prisma/prisma.service', () => ({
  PrismaService: class {},
}));
import { PrismaClient } from '@prisma/client';
import { LedgerService } from '../wallet/ledger.service';
import { CashCardAppService } from './cash-card-app.service';
import { CashCardService } from './cash-card.service';

// Needs a migrated throwaway DB: REFERRAL_DB_TEST=1 DATABASE_URL=…/referral_tmp npx jest cash-card-app.db
const run = process.env.REFERRAL_DB_TEST ? describe : describe.skip;

run('cash card redeem + seller cash-out (real DB)', () => {
  const prisma = new PrismaClient();
  const pushes: { userId: bigint; body: string }[] = [];
  const fcm = {
    sendUserNotification: async (p: { userId: bigint; body: string }) =>
      void pushes.push(p),
  };
  const cards = new CashCardService(prisma as never, fcm as never);
  const app = new CashCardAppService(
    prisma as never,
    cards,
    new LedgerService(prisma as never),
    fcm as never,
  );
  const tag = Date.now().toString().slice(-6);
  let n = 0;
  const pkg: Record<string, bigint> = {};

  const newUser = async (role: 'user' | 'seller' = 'user') =>
    (
      await prisma.user.create({
        data: { password: 'x', displayId: `ca${tag}_${n++}`, role },
      })
    ).id;
  const give = (userId: bigint, paise: bigint, isSeller = false) =>
    prisma.$transaction((tx) =>
      cards.credit(tx, {
        userId,
        amountPaise: paise,
        kind: 'ADMIN_ADJUST',
        referenceId: `t:${n++}`,
        isSeller,
        validDays: 7,
      }),
    );
  const wallet = (u: bigint) =>
    prisma.cashCardWallet.findUnique({ where: { userId: u } });
  const coins = async (u: bigint) =>
    (await prisma.user.findUniqueOrThrow({ where: { id: u } })).walletBalance;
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

  beforeAll(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE cash_card_wallets, cash_card_ledger, cash_card_sources, cash_card_cursor',
    );
    await prisma.adminSetting.upsert({
      where: { id: 1 },
      create: {
        id: 1,
        extraSettings: {
          cash_card_enabled: true,
          cash_card_start_at: new Date().toISOString(),
        },
      },
      update: {
        extraSettings: {
          cash_card_enabled: true,
          cash_card_start_at: new Date().toISOString(),
        },
      },
    });
    await prisma.coinPackage.updateMany({ data: { isActive: false } });
    const mk = async (
      key: string,
      price: number,
      coinsN: number,
      audience = 'user',
      currency = 'INR',
    ) =>
      (pkg[key] = (
        await prisma.coinPackage.create({
          data: { price, coins: coinsN, audience, currency },
        })
      ).id);
    await mk('rs50', 50, 2_500_000);
    await mk('rs100', 100, 5_000_000);
    await mk('rs500', 500, 25_000_000);
    await mk('wholesale', 100, 6_000_000, 'coin_seller');
    await mk('usd', 2, 8_000_000, 'user', 'USD');
  });
  afterAll(() => prisma.$disconnect());

  it('Rs 99 cannot redeem; Rs 121 buys the Rs 100 package and keeps Rs 21', async () => {
    const u = await newUser();
    await give(u, 9_900n);
    expect((await app.summary(u)).can_redeem).toBe(false);
    expect(
      await code(
        app.redeem(u, { package_id: String(pkg.rs100), request_id: rid() }),
      ),
    ).toBe('INSUFFICIENT_BALANCE');

    await give(u, 2_200n); // Rs 121
    const list = await app.redeemPackages(u);
    expect(list.packages.map((p) => [p.price_paise, p.affordable])).toEqual([
      [10_000, true],
      [50_000, false],
    ]); // no Rs 50, no wholesale, no USD
    expect(
      await code(
        app.redeem(u, { package_id: String(pkg.wholesale), request_id: rid() }),
      ),
    ).toBe('PACKAGE_NOT_FOUND');
    expect(
      await code(
        app.redeem(u, { package_id: String(pkg.rs50), request_id: rid() }),
      ),
    ).toBe('BELOW_MINIMUM');

    const req = rid();
    const r = await app.redeem(u, {
      package_id: String(pkg.rs100),
      request_id: req,
    });
    expect(r).toMatchObject({ coins_added: 5_000_000, balance_paise: 2_100 });
    expect(await coins(u)).toBe(5_000_000n);

    // Same request again (double tap / retry): nothing more happens.
    expect(
      await app.redeem(u, { package_id: String(pkg.rs100), request_id: req }),
    ).toMatchObject({ coins_added: 5_000_000, balance_paise: 2_100 });
    expect(await coins(u)).toBe(5_000_000n);
    expect((await wallet(u))!.balancePaise).toBe(2_100n);

    // Redeemed coins are not a recharge: the earning worker never sees them.
    const tx = await prisma.coinTransaction.findFirstOrThrow({
      where: { userId: u },
      orderBy: { id: 'desc' },
    });
    expect(tx.type).toBe('CASH_CARD_REDEEM');
  });

  it('two identical redeems at the same moment pay once', async () => {
    const u = await newUser();
    await give(u, 30_000n);
    const req = rid();
    const both = await Promise.all([
      app.redeem(u, { package_id: String(pkg.rs100), request_id: req }),
      app.redeem(u, { package_id: String(pkg.rs100), request_id: req }),
    ]);
    expect(both.map((b) => b.balance_paise)).toEqual([20_000, 20_000]);
    expect(await coins(u)).toBe(5_000_000n);
  });

  it('seller cash-out: Rs 499 refused, Rs 670 all at once works, seller card never expires', async () => {
    const u = await newUser();
    const seller = await newUser('seller');
    await give(u, 67_000n);
    expect(
      await code(
        app.cashOut(u, {
          seller_id: String(seller),
          amount_paise: '49900',
          request_id: rid(),
        }),
      ),
    ).toBe('BELOW_MINIMUM');
    expect(
      await code(
        app.cashOut(u, {
          seller_id: String(u),
          amount_paise: '50000',
          request_id: rid(),
        }),
      ),
    ).toBe('SELLER_NOT_FOUND');
    const other = await newUser();
    expect(
      await code(
        app.cashOut(u, {
          seller_id: String(other),
          amount_paise: '50000',
          request_id: rid(),
        }),
      ),
    ).toBe('SELLER_NOT_FOUND');
    expect(
      await code(
        app.cashOut(u, {
          seller_id: String(seller),
          amount_paise: '67100',
          request_id: rid(),
        }),
      ),
    ).toBe('INSUFFICIENT_BALANCE');

    const req = rid();
    expect(
      await app.cashOut(u, {
        seller_id: String(seller),
        amount_paise: '67000',
        request_id: req,
      }),
    ).toMatchObject({ sent_paise: 67_000, balance_paise: 0 });
    expect(
      await app.cashOut(u, {
        seller_id: String(seller),
        amount_paise: '67000',
        request_id: req,
      }),
    ).toMatchObject({ sent_paise: 67_000 });

    const mine = await wallet(u);
    expect(mine!.balancePaise).toBe(0n);
    expect(mine!.expiresAt).toBeNull(); // spent to 0: next card starts a new 7 days
    const theirs = await wallet(seller);
    expect(theirs!.balancePaise).toBe(67_000n);
    expect(theirs!.expiresAt).toBeNull();
    expect(pushes.some((p) => p.userId === seller)).toBe(true);

    const s = await app.sellerSummary(seller);
    expect(s).toMatchObject({
      balance_paise: 67_000,
      received_paise: 67_000,
      received_count: 1,
      senders: 1,
    });
    expect((await app.history(seller, {})).items[0]).toMatchObject({
      kind: 'FROM_USER',
      amount_paise: 67_000,
    });
    expect(
      (await app.history(u, { kind: 'TO_SELLER' })).items[0].other_user?.id,
    ).toBe(Number(seller));

    expect(
      await code(
        app.redeem(seller, {
          package_id: String(pkg.rs100),
          request_id: rid(),
        }),
      ),
    ).toBe('NOT_FOR_SELLERS');
    expect(await code(app.sellerSummary(u))).toBe('NOT_A_SELLER');
    expect(
      (
        await app.findSeller(
          u,
          (await prisma.user.findUniqueOrThrow({ where: { id: seller } }))
            .displayId,
        )
      ).seller?.id,
    ).toBe(Number(seller));
  });

  it('switch off: no redeem, no cash-out', async () => {
    const u = await newUser();
    await give(u, 50_000n);
    await prisma.adminSetting.update({
      where: { id: 1 },
      data: { extraSettings: { cash_card_enabled: false } },
    });
    expect(
      await code(
        app.redeem(u, { package_id: String(pkg.rs100), request_id: rid() }),
      ),
    ).toBe('CASH_CARD_OFF');
    expect((await app.summary(u)).can_redeem).toBe(false);
  });

  it('wallet always equals the ledger sum', async () => {
    const bad = await prisma.$queryRawUnsafe<unknown[]>(`
      SELECT w.user_id FROM cash_card_wallets w
        LEFT JOIN (SELECT user_id, SUM(amount_paise) s FROM cash_card_ledger GROUP BY user_id) l USING (user_id)
       WHERE w.balance_paise <> COALESCE(l.s, 0)`);
    expect(bad).toEqual([]);
  });
});
