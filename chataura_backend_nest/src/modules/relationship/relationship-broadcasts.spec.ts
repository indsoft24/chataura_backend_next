jest.mock('@nestjs/schedule', () => ({ Cron: () => () => undefined }));
jest.mock('../../common/fcm/fcm.service', () => ({ FcmService: class {} }));
jest.mock('../../common/prisma/prisma.service', () => ({ PrismaService: class {} }));
jest.mock('../wallet/ledger.service', () => ({ LedgerService: class {} }));
jest.mock('./relationship-engine.service', () => ({
  RelationshipEngineService: class {},
  DEFAULT_FORMATION_THRESHOLD_COINS: 0n,
  DEFAULT_UNBIND_COST_COINS: 0,
}));
import { BROADCAST_TTL_MS, RelationshipService } from './relationship.service';

function fakePrisma() {
  const calls = { types: 0, rules: 0, scores: 0 };
  let point = 10;
  const type = { id: 1, code: 'cp', enabled: true };
  return {
    calls,
    relationshipType: {
      findMany: async () => (calls.types++, [type]),
      findFirst: async () => type,
    },
    relationshipGiftRule: {
      findFirst: async () => (calls.rules++, { giftId: BigInt(point) }),
      upsert: async () => ((point = 99), { id: 1, giftId: 99n, pointValue: 1, enabled: true }),
    },
    relationshipPeriodScore: {
      findMany: async () => (
        calls.scores++,
        [{ rank: 1, score: 5, relationshipId: 7, relationship: { userLowId: 1n, userHighId: 2n } }]
      ),
    },
    user: { findMany: async () => [] },
  };
}

describe('relationship broadcasts cache', () => {
  afterEach(() => jest.useRealTimers());

  it('answers repeat polls of a room from memory, per room and per limit', async () => {
    const p = fakePrisma();
    const svc = new RelationshipService(p as never, {} as never, {} as never, {} as never);
    const first = await svc.broadcasts({ roomId: 'a', limit: 6 });
    expect(first.items[0]).toMatchObject({ type_code: 'cp', gift_id: 10, score: 5 });
    await svc.broadcasts({ roomId: 'a', limit: 6 });
    expect(p.calls.scores).toBe(1);
    await svc.broadcasts({ roomId: 'b', limit: 6 });
    await svc.broadcasts({ roomId: 'a', limit: 3 });
    expect(p.calls.scores).toBe(3);
    // type + gift rule catalog is read once for all rooms
    expect(p.calls.types).toBe(1);
    expect(p.calls.rules).toBe(1);
  });

  it('reloads after the ttl', async () => {
    jest.useFakeTimers({ now: 5_000_000 });
    const p = fakePrisma();
    const svc = new RelationshipService(p as never, {} as never, {} as never, {} as never);
    await svc.broadcasts({ roomId: 'a' });
    jest.setSystemTime(5_000_000 + BROADCAST_TTL_MS + 1);
    await svc.broadcasts({ roomId: 'a' });
    expect(p.calls.scores).toBe(2);
  });

  it('an admin gift rule edit shows at once', async () => {
    const p = fakePrisma();
    const svc = new RelationshipService(p as never, {} as never, {} as never, {} as never);
    await svc.broadcasts({ roomId: 'a' });
    await svc.adminUpsertGiftRule({ type_code: 'cp', gift_id: 99, point_value: 1 } as never);
    expect((await svc.broadcasts({ roomId: 'a' })).items[0]).toMatchObject({ gift_id: 99 });
  });
});
