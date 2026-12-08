import { HttpStatus } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ThrottlerException } from '@nestjs/throttler';
import Redis from 'ioredis';
import { AppThrottlerGuard } from '../guards/app-throttler.guard';
import { RedisThrottlerStorage, THROTTLE_PREFIX, THROTTLE_SCRIPT } from './redis-throttler.storage';

/**
 * Stand-in for ioredis: `eval` runs a JS copy of THROTTLE_SCRIPT on in-memory keys with a fake clock.
 * The real Lua is checked against a real Redis in the last block (set THROTTLE_REDIS_TEST_URL).
 */
class FakeRedis {
  status = 'ready';
  calls: unknown[][] = [];
  zsets = new Map<string, { score: number; expiresAt: number }[]>();
  blocks = new Map<string, number>();
  fail: Error | null = null;
  hang = false;
  constructor(private readonly clock: () => number) {}
  async eval(script: string, n: number, hk: string, bk: string, now: number, ttl: number, limit: number, block: number) {
    this.calls.push([hk, bk]);
    if (this.fail) throw this.fail;
    if (this.hang) return new Promise(() => {});
    expect(script).toBe(THROTTLE_SCRIPT);
    expect(n).toBe(2);
    const t = this.clock();
    const bUntil = this.blocks.get(bk) ?? 0;
    if (bUntil > t) return [limit + 1, bUntil - t, 1, bUntil - t];
    let z = (this.zsets.get(hk) ?? []).filter((h) => h.score > now - ttl && h.expiresAt > t);
    z.push({ score: now, expiresAt: t + ttl });
    z = z.map((h) => ({ ...h, expiresAt: t + ttl }));
    this.zsets.set(hk, z);
    if (z.length > limit) {
      this.zsets.delete(hk);
      this.blocks.set(bk, t + block);
      return [z.length, block, 1, block];
    }
    return [z.length, z[0].score + ttl - now, 0, 0];
  }
}

const TTL = 60_000;
const made: RedisThrottlerStorage[] = [];
afterEach(() => made.splice(0).forEach((s) => s.onApplicationShutdown())); // memory fallback timers

function setup(timeoutMs = 500) {
  let t = 1_000_000;
  const redis = new FakeRedis(() => t);
  let client: FakeRedis | null = redis;
  const storage = new RedisThrottlerStorage(() => client as any, () => t, timeoutMs);
  made.push(storage);
  return {
    storage, redis,
    advance: (ms: number) => { t += ms; },
    setClient: (c: FakeRedis | null) => { client = c; },
  };
}

async function hitN(s: RedisThrottlerStorage, n: number, limit: number, key = 'k1') {
  let last;
  for (let i = 0; i < n; i++) last = await s.increment(key, TTL, limit, TTL, 'default');
  return last!;
}

describe('RedisThrottlerStorage', () => {
  it('counts hits in Redis under the thr: prefix', async () => {
    const s = setup();
    const r = await hitN(s.storage, 3, 5);
    expect(r).toEqual({ totalHits: 3, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 });
    expect(s.redis.calls[0]).toEqual([`${THROTTLE_PREFIX}k1`, `${THROTTLE_PREFIX}k1:blk`]);
  });

  it('blocks on the hit over the limit, stays blocked for blockDuration', async () => {
    const s = setup();
    expect((await hitN(s.storage, 5, 5)).isBlocked).toBe(false);
    const over = await s.storage.increment('k1', TTL, 5, TTL, 'default');
    expect(over.isBlocked).toBe(true);
    expect(over.timeToBlockExpire).toBe(60);
    s.advance(30_000);
    const still = await s.storage.increment('k1', TTL, 5, TTL, 'default');
    expect(still.isBlocked).toBe(true);
    expect(still.timeToBlockExpire).toBe(30);
  });

  it('resets after the TTL: old hits expire, block ends and counting starts from 1', async () => {
    const s = setup();
    await hitN(s.storage, 5, 5);
    s.advance(TTL + 1);
    expect((await s.storage.increment('k1', TTL, 5, TTL, 'default')).totalHits).toBe(1);

    await hitN(s.storage, 5, 5); // over the limit -> blocked
    s.advance(TTL + 1);
    const after = await s.storage.increment('k1', TTL, 5, TTL, 'default');
    expect(after).toMatchObject({ totalHits: 1, isBlocked: false });
  });

  it('keys are separate (user id vs IP trackers do not share counts)', async () => {
    const s = setup();
    await hitN(s.storage, 5, 5, 'usr_1');
    expect((await s.storage.increment('ip_1.2.3.4', TTL, 5, TTL, 'default')).totalHits).toBe(1);
  });

  it('Redis not ready -> memory fallback, still limits, no Redis call', async () => {
    const s = setup();
    s.redis.status = 'reconnecting';
    const r = await hitN(s.storage, 6, 5);
    expect(r.isBlocked).toBe(true);
    expect(s.redis.calls).toHaveLength(0);
  });

  it('no client -> memory fallback', async () => {
    const s = setup();
    s.setClient(null);
    expect((await hitN(s.storage, 2, 5)).totalHits).toBe(2);
  });

  it('Redis error -> memory fallback, never throws', async () => {
    const s = setup();
    s.redis.fail = new Error('ECONNRESET');
    await expect(s.storage.increment('k1', TTL, 5, TTL, 'default')).resolves.toMatchObject({ totalHits: 1, isBlocked: false });
  });

  it('Redis slow -> memory fallback after the timeout', async () => {
    const s = setup(20);
    s.redis.hang = true;
    await expect(s.storage.increment('k1', TTL, 5, TTL, 'default')).resolves.toMatchObject({ totalHits: 1 });
  });
});

describe('AppThrottlerGuard with RedisThrottlerStorage', () => {
  function ctx(req: any) {
    const res = { header: jest.fn() };
    class C {}
    function h() {}
    return {
      getType: () => 'http',
      getHandler: () => h,
      getClass: () => C,
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
    } as any;
  }

  async function guardWith(storage: RedisThrottlerStorage) {
    const g = new AppThrottlerGuard({ throttlers: [{ name: 'default', ttl: TTL, limit: 3 }] }, storage, new Reflector());
    await g.onModuleInit();
    return g;
  }

  it('answers 429 once the limit is reached (by user id), and passes again after the TTL', async () => {
    const s = setup();
    const g = await guardWith(s.storage);
    const c = ctx({ user: { id: 7 }, headers: {} });
    for (let i = 0; i < 3; i++) await expect(g.canActivate(c)).resolves.toBe(true);
    const err = await g.canActivate(c).catch((e) => e);
    expect(err).toBeInstanceOf(ThrottlerException);
    expect(err.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    // other user is not affected
    await expect(g.canActivate(ctx({ user: { id: 8 }, headers: {} }))).resolves.toBe(true);
    s.advance(TTL + 1);
    await expect(g.canActivate(c)).resolves.toBe(true);
  });

  it('still answers 429 when Redis is down (memory fallback)', async () => {
    const s = setup();
    s.redis.status = 'end';
    const g = await guardWith(s.storage);
    const c = ctx({ headers: { 'x-real-ip': '9.9.9.9' } });
    for (let i = 0; i < 3; i++) await g.canActivate(c);
    const err = await g.canActivate(c).catch((e) => e);
    expect(err.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
  });
});

// The real Lua script against a real Redis: THROTTLE_REDIS_TEST_URL=redis://localhost:6379/15 npx jest redis-throttler
const realUrl = process.env.THROTTLE_REDIS_TEST_URL;
(realUrl ? describe : describe.skip)('THROTTLE_SCRIPT on a real Redis', () => {
  let redis: Redis;
  const key = `test-${process.pid}-${Date.now()}`;
  beforeAll(async () => {
    redis = new Redis(realUrl!, { maxRetriesPerRequest: 1 });
    await redis.ping();
  });
  afterAll(async () => {
    await redis.del(`${THROTTLE_PREFIX}${key}`, `${THROTTLE_PREFIX}${key}:blk`);
    await redis.quit();
  });

  it('limits, blocks, sets TTLs and resets when they end', async () => {
    const s = new RedisThrottlerStorage(() => redis);
    const ttl = 400;
    for (let i = 1; i <= 3; i++) {
      expect(await s.increment(key, ttl, 3, ttl, 'default')).toMatchObject({ totalHits: i, isBlocked: false });
    }
    expect(await redis.pttl(`${THROTTLE_PREFIX}${key}`)).toBeGreaterThan(0);
    const over = await s.increment(key, ttl, 3, ttl, 'default');
    expect(over).toMatchObject({ isBlocked: true, timeToBlockExpire: 1 });
    expect(await redis.pttl(`${THROTTLE_PREFIX}${key}:blk`)).toBeGreaterThan(0);
    expect((await s.increment(key, ttl, 3, ttl, 'default')).isBlocked).toBe(true);
    await new Promise((r) => setTimeout(r, ttl + 50));
    expect(await s.increment(key, ttl, 3, ttl, 'default')).toMatchObject({ totalHits: 1, isBlocked: false });
  });
});
