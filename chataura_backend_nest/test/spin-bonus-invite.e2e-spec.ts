import { NestFastifyApplication } from '@nestjs/platform-fastify';
import {
  authHeader,
  createTestApp,
  creditCoins,
  parse,
  prisma,
  registerVerified,
} from './e2e.helpers';

describe('Spin / bonuses / invite / calls stub (e2e)', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    app = await createTestApp();
    await prisma.adminSetting.upsert({
      where: { id: 1 },
      update: { spinCost: 50 },
      create: { id: 1, spinCost: 50 },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('spin prizes + play', async () => {
    const user = await registerVerified(app);
    await creditCoins(user.id, 200);
    const prizes = await app.inject({
      method: 'GET',
      url: '/api/v1/spin/prizes',
      headers: authHeader(user.token),
    });
    const list = parse<{
      spin_cost: number;
      prizes: Array<{ type: string; probability: number }>;
    }>(prizes.payload);
    expect(list.success).toBe(true);
    expect(list.data?.spin_cost).toBe(50);
    expect(list.data?.prizes.length).toBeGreaterThan(0);

    const play = await app.inject({
      method: 'POST',
      url: '/api/v1/spin/play',
      headers: authHeader(user.token),
      payload: {},
    });
    const result = parse<{
      prize_type: string;
      prize_value: number;
      new_balance: number;
    }>(play.payload);
    expect(result.success).toBe(true);
    expect(['coins', 'gift', 'loss']).toContain(result.data?.prize_type);
    expect(result.data!.new_balance).toBeGreaterThanOrEqual(0);
  });

  it('bonuses config/status and claims', async () => {
    const user = await registerVerified(app);
    const cfg = await app.inject({
      method: 'GET',
      url: '/api/v1/bonuses/config',
      headers: authHeader(user.token),
    });
    const config = parse<{ admob: { coins: number } }>(cfg.payload);
    expect(config.success).toBe(true);
    expect(config.data?.admob).toBeTruthy();

    const status = await app.inject({
      method: 'GET',
      url: '/api/v1/bonuses/status',
      headers: authHeader(user.token),
    });
    expect(parse(status.payload).success).toBe(true);

    const admob = await app.inject({
      method: 'POST',
      url: '/api/v1/bonuses/claim-admob',
      headers: authHeader(user.token),
      payload: {},
    });
    const admobBody = parse<{
      bonus: { coins: number; bonus_type: string };
      wallet_balance: number;
    }>(admob.payload);
    expect(admobBody.success).toBe(true);
    expect(admobBody.data?.bonus.bonus_type).toBe('admob');
    expect(admobBody.data!.wallet_balance).toBeGreaterThanOrEqual(0);

    const game = await app.inject({
      method: 'POST',
      url: '/api/v1/bonuses/claim-game',
      headers: authHeader(user.token),
      payload: { game_type: 'game_1', won: true },
    });
    const gameBody = parse<{
      bonus: { bonus_type: string };
      wallet_balance: number;
    }>(game.payload);
    expect(gameBody.success).toBe(true);
    expect(gameBody.data!.wallet_balance).toBeGreaterThanOrEqual(0);

    const streak = await app.inject({
      method: 'POST',
      url: '/api/v1/bonuses/claim-streak',
      headers: authHeader(user.token),
      payload: {},
    });
    const streakBody = parse<{
      bonus: { bonus_type: string; streak_count: number };
      wallet_balance: number;
    }>(streak.payload);
    expect(streakBody.success).toBe(true);
    expect(streakBody.data?.bonus.bonus_type).toBe('streak');
    expect(streakBody.data!.wallet_balance).toBeGreaterThanOrEqual(0);
  });

  it('invite info + apply (not self)', async () => {
    const inviter = await registerVerified(app);
    const invitee = await registerVerified(app);

    const mine = await app.inject({
      method: 'GET',
      url: '/api/v1/users/me/invite',
      headers: authHeader(inviter.token),
    });
    const info = parse<{
      invite_code: string;
      invite_link: string;
      total_invited: number;
    }>(mine.payload);
    expect(info.success).toBe(true);
    expect(info.data?.invite_code).toBeTruthy();
    expect(info.data?.invite_link).toContain(info.data!.invite_code);

    const self = await app.inject({
      method: 'POST',
      url: '/api/v1/invite/apply',
      headers: authHeader(inviter.token),
      payload: { invite_code: info.data!.invite_code },
    });
    expect(parse(self.payload).success).toBe(false);

    const apply = await app.inject({
      method: 'POST',
      url: '/api/v1/invite/apply',
      headers: authHeader(invitee.token),
      payload: { invite_code: info.data!.invite_code },
    });
    expect(parse(apply.payload).success).toBe(true);
  });

  it('concurrent duplicate apply invite requests execute exactly once and reject race condition with ALREADY_APPLIED (30 callers)', async () => {
    const inviter = await registerVerified(app);
    const invitee = await registerVerified(app);
    const inviteCode = inviter.inviteCode;

    // Fire 30 concurrent requests with the same invitee token and invite code
    const requests = Array.from({ length: 30 }, () =>
      app.inject({
        method: 'POST',
        url: '/api/v1/invite/apply',
        headers: authHeader(invitee.token),
        payload: { invite_code: inviteCode },
      }),
    );

    const responses = await Promise.all(requests);
    const successes = responses.filter(
      (r) => parse(r.payload).success === true,
    );
    const alreadyApplied = responses.filter(
      (r) => parse(r.payload).error?.code === 'ALREADY_APPLIED',
    );

    expect(successes).toHaveLength(1);
    expect(alreadyApplied).toHaveLength(29);

    // Verify referee bonus transaction exists EXACTLY once
    const refereeTx = await prisma.coinTransaction.findMany({
      where: {
        userId: BigInt(invitee.id),
        type: 'REFERRAL_REFEREE',
      },
    });
    expect(refereeTx).toHaveLength(1);

    // Verify referrer bonus transaction exists EXACTLY once for this user
    const referrerTx = await prisma.coinTransaction.findMany({
      where: {
        userId: BigInt(inviter.id),
        type: 'REFERRAL_REFERRER',
        referenceId: `ref_bonus_${invitee.id}`,
      },
    });
    expect(referrerTx).toHaveLength(1);
  });

  it('signing up with a code pays the referral milestone once and counts in total earned', async () => {
    const settings = await prisma.adminSetting.findUnique({ where: { id: 1 } });
    const extra = (settings?.extraSettings as Record<string, unknown>) ?? {};
    await prisma.adminSetting.update({
      where: { id: 1 },
      data: {
        extraSettings: {
          ...extra,
          referral_milestone_enabled: true,
          referral_milestone_required_count: 2,
          referral_milestone_coins: 70,
          referral_milestone_2_enabled: true,
          referral_milestone_2_required_count: 3,
          referral_milestone_2_coins: 90,
          referral_milestone_3_enabled: true,
          referral_milestone_3_required_count: 4,
          referral_milestone_3_coins: 110,
        },
      },
    });
    try {
      const inviter = await registerVerified(app);
      for (let i = 0; i < 3; i++) {
        await registerVerified(app, { invite: inviter.inviteCode });
      }

      const milestone = await prisma.coinTransaction.findMany({
        where: { userId: BigInt(inviter.id), type: 'REFERRAL_MILESTONE' },
      });
      // 2-friend and 3-friend tasks paid once each; the 4-friend task not yet.
      expect(milestone.map((t) => Number(t.coinAmount)).sort()).toEqual([70, 90]);

      const info = parse<{
        total_invited: number;
        total_earned_coins: number;
        referral_milestones: Array<{ required_count: number; claimed: boolean }>;
      }>(
        (
          await app.inject({
            method: 'GET',
            url: '/api/v1/users/me/invite',
            headers: authHeader(inviter.token),
          })
        ).payload,
      );
      const paid = await prisma.coinTransaction.aggregate({
        where: { userId: BigInt(inviter.id), type: { in: ['REFERRAL_REFERRER', 'REFERRAL_MILESTONE'] } },
        _sum: { coinAmount: true },
      });
      expect(info.data?.total_invited).toBe(3);
      expect(info.data?.total_earned_coins).toBe(Number(paid._sum.coinAmount));
      expect(info.data!.total_earned_coins).toBeGreaterThanOrEqual(160);
      expect(info.data?.referral_milestones.map((m) => [m.required_count, m.claimed])).toEqual([
        [2, true],
        [3, true],
        [4, false],
      ]);
    } finally {
      await prisma.adminSetting.update({
        where: { id: 1 },
        data: { extraSettings: extra as object },
      });
    }
  });

  it('availability is busy only in a live room', async () => {
    const user = await registerVerified(app);
    const idle = await app.inject({
      method: 'GET',
      url: '/api/v1/users/me/availability',
      headers: authHeader(user.token),
    });
    const before = parse<{
      is_busy: boolean;
      is_in_room: boolean;
      can_start_call: boolean;
    }>(idle.payload);
    expect(before.success).toBe(true);
    expect(before.data?.is_busy).toBe(false);
    expect(before.data?.can_start_call).toBe(false);

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/rooms',
      headers: authHeader(user.token),
      payload: { title: `Avail ${Date.now()}` },
    });
    const roomId = parse<{ id: string }>(created.payload).data!.id;
    await app.inject({
      method: 'POST',
      url: `/api/v1/rooms/${roomId}/join`,
      headers: authHeader(user.token),
      payload: {},
    });
    const busy = await app.inject({
      method: 'GET',
      url: '/api/v1/users/me/availability',
      headers: authHeader(user.token),
    });
    const after = parse<{
      is_busy: boolean;
      is_in_room: boolean;
      active_room_id: string;
    }>(busy.payload);
    expect(after.data?.is_busy).toBe(true);
    expect(after.data?.is_in_room).toBe(true);
    expect(after.data?.active_room_id).toBe(roomId);
  });

  it('/call/* stays FEATURE_DISABLED', async () => {
    const user = await registerVerified(app);
    for (const url of [
      '/api/v1/call/token',
      '/api/v1/call/initiate',
      '/api/v1/agora/token',
      '/api/v1/calls/history',
    ]) {
      const res = await app.inject({
        method:
          url.includes('initiate') || url.includes('agora') ? 'POST' : 'GET',
        url,
        headers: authHeader(user.token),
        payload: {},
      });
      const body = parse(res.payload);
      expect(body.success).toBe(false);
      expect(body.error?.code).toBe('FEATURE_DISABLED');
    }
  });
});
