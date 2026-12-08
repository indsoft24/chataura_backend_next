import { CircuitOpenError } from '../resilience/circuit-breaker';
import { TimeoutError } from '../resilience/with-timeout';
import {
  FCM_FAILED_CAP,
  FCM_FAILED_KEY,
  FCM_RETRY_CAP,
  FCM_RETRY_KEY,
  FcmRetryQueue,
} from './fcm-retry-queue';

/** Tiny in-memory stand-in for the ioredis list commands used here. */
class FakeRedis {
  status = 'ready';
  lists = new Map<string, string[]>();
  private l(k: string) {
    if (!this.lists.has(k)) this.lists.set(k, []);
    return this.lists.get(k)!;
  }
  async llen(k: string) { return this.l(k).length; }
  async lpush(k: string, ...v: string[]) { for (const x of v) this.l(k).unshift(x); return this.l(k).length; }
  async rpop(k: string) { return this.l(k).pop() ?? null; }
  async ltrim(k: string, a: number, b: number) { this.lists.set(k, this.l(k).slice(a, b + 1)); return 'OK'; }
  jobs(k: string) { return this.l(k).map((x) => JSON.parse(x)); }
}

function setup(sendImpl: (token: string) => Promise<unknown>) {
  let t = 1_000_000;
  const redis = new FakeRedis();
  const dropped: string[] = [];
  let open = false;
  const q = new FcmRetryQueue({
    redis: () => redis as any,
    send: (token) => sendImpl(token),
    dropToken: async (token) => { dropped.push(token); },
    breakerOpen: () => open,
    now: () => t,
  });
  return {
    q, redis, dropped,
    advance: (ms: number) => { t += ms; },
    setOpen: (v: boolean) => { open = v; },
  };
}

const MIN = 60_000;
const serverError = () => Object.assign(new Error('internal'), { code: 'messaging/internal-error' });

describe('FcmRetryQueue', () => {
  it('enqueue stores token, payload, attempt 0 and nextAt = now + 1 min', async () => {
    const s = setup(async () => 'ok');
    expect(await s.q.enqueue('tok-aaaaaaaaaaaa', { data: { a: '1' } })).toBe(true);
    const [job] = s.redis.jobs(FCM_RETRY_KEY);
    expect(job).toEqual({ token: 'tok-aaaaaaaaaaaa', payload: { data: { a: '1' } }, attempt: 0, nextAt: 1_000_000 + MIN });
  });

  it('does not retry before nextAt, sends once due', async () => {
    const send = jest.fn(async () => 'ok');
    const s = setup(send);
    await s.q.enqueue('tok-aaaaaaaaaaaa', {});
    expect((await s.q.processDue()).sent).toBe(0);
    expect(s.redis.jobs(FCM_RETRY_KEY)).toHaveLength(1);
    s.advance(MIN);
    expect((await s.q.processDue()).sent).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(s.redis.jobs(FCM_RETRY_KEY)).toHaveLength(0);
  });

  it('retries 3 times with 1 / 5 / 15 min backoff, then moves to fcm:failed', async () => {
    const send = jest.fn(async () => { throw new TimeoutError('FCM send', 10_000); });
    const s = setup(send);
    await s.q.enqueue('tok-aaaaaaaaaaaa', {});

    s.advance(MIN);
    expect((await s.q.processDue()).requeued).toBe(1);
    expect(s.redis.jobs(FCM_RETRY_KEY)[0]).toMatchObject({ attempt: 1 });

    s.advance(5 * MIN - 1);
    expect(await s.q.processDue()).toMatchObject({ requeued: 0, failed: 0 });
    s.advance(1);
    expect((await s.q.processDue()).requeued).toBe(1);
    expect(s.redis.jobs(FCM_RETRY_KEY)[0]).toMatchObject({ attempt: 2 });

    s.advance(15 * MIN);
    expect((await s.q.processDue()).failed).toBe(1);
    expect(send).toHaveBeenCalledTimes(3);
    expect(s.redis.jobs(FCM_RETRY_KEY)).toHaveLength(0);
    expect(s.redis.jobs(FCM_FAILED_KEY)[0]).toMatchObject({ token: 'tok-aaaaaaaaaaaa', attempt: 3 });
  });

  it('sends nothing while the breaker is open; an open error mid-round is not an attempt', async () => {
    let first = true;
    const send = jest.fn(async () => {
      if (first) { first = false; throw new CircuitOpenError('fcm'); }
      return 'ok';
    });
    const s = setup(send);
    await s.q.enqueue('tok-aaaaaaaaaaaa', {});
    s.advance(MIN);
    s.setOpen(true);
    await s.q.processDue();
    expect(send).not.toHaveBeenCalled();
    s.setOpen(false);
    await s.q.processDue();
    expect(s.redis.jobs(FCM_RETRY_KEY)[0]).toMatchObject({ attempt: 0 });
    expect((await s.q.processDue()).sent).toBe(1);
  });

  it('dead token on retry: token removed, job not kept', async () => {
    const s = setup(async () => {
      throw Object.assign(new Error('gone'), { code: 'messaging/registration-token-not-registered' });
    });
    await s.q.enqueue('tok-aaaaaaaaaaaa', {});
    s.advance(MIN);
    expect((await s.q.processDue()).dropped).toBe(1);
    expect(s.dropped).toEqual(['tok-aaaaaaaaaaaa']);
    expect(s.redis.jobs(FCM_RETRY_KEY)).toHaveLength(0);
  });

  it('queue is capped; Redis not ready only logs', async () => {
    const s = setup(async () => 'ok');
    s.redis.lists.set(FCM_RETRY_KEY, new Array(FCM_RETRY_CAP).fill('{}'));
    expect(await s.q.enqueue('tok-aaaaaaaaaaaa', {})).toBe(false);
    s.redis.status = 'reconnecting';
    expect(await s.q.enqueue('tok-aaaaaaaaaaaa', {})).toBe(false);
    expect(await s.q.processDue()).toEqual({ sent: 0, requeued: 0, failed: 0, dropped: 0 });
  });

  it('fcm:failed is trimmed to its cap', async () => {
    const s = setup(async () => { throw serverError(); });
    s.redis.lists.set(FCM_FAILED_KEY, new Array(FCM_FAILED_CAP).fill('{}'));
    s.redis.lists.set(FCM_RETRY_KEY, [JSON.stringify({ token: 'tok-aaaaaaaaaaaa', payload: {}, attempt: 2, nextAt: 0 })]);
    expect((await s.q.processDue()).failed).toBe(1);
    expect(s.redis.jobs(FCM_FAILED_KEY)).toHaveLength(FCM_FAILED_CAP);
    expect(s.redis.jobs(FCM_FAILED_KEY)[0]).toMatchObject({ attempt: 3 });
  });
});
