import { Logger, OnApplicationShutdown } from '@nestjs/common';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import type { ThrottlerStorageRecord } from '@nestjs/throttler/dist/throttler-storage-record.interface';
import type Redis from 'ioredis';
import { withTimeout } from '../resilience/with-timeout';

export const THROTTLE_PREFIX = 'thr:';
/** A Redis call slower than this falls back to memory for that request. */
export const THROTTLE_REDIS_TIMEOUT_MS = 500;
const WARN_EVERY_MS = 60_000;

/**
 * Same rules as the library's in-memory storage, kept atomic in one script:
 * - every hit lives `ttl` ms (sorted set, score = hit time), the count is the hits still alive;
 * - the hit that goes over `limit` sets a block key for `blockDuration` ms and clears the hits,
 *   so when the block ends counting starts again from 0 (memory storage resets the same way);
 * - while blocked, hits are not counted.
 * KEYS: hits, block. ARGV: now, ttl, limit, blockDuration, member.
 * Returns {totalHits, msToExpire, isBlocked (0/1), msToBlockExpire}.
 */
export const THROTTLE_SCRIPT = `
local hk = KEYS[1]
local bk = KEYS[2]
local now = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local blockMs = tonumber(ARGV[4])
local bpttl = redis.call('PTTL', bk)
if bpttl > 0 then
  return {limit + 1, bpttl, 1, bpttl}
end
redis.call('ZREMRANGEBYSCORE', hk, '-inf', now - ttl)
redis.call('ZADD', hk, now, ARGV[5])
redis.call('PEXPIRE', hk, ttl)
local hits = redis.call('ZCARD', hk)
if hits > limit then
  redis.call('DEL', hk)
  redis.call('SET', bk, '1', 'PX', blockMs)
  return {hits, blockMs, 1, blockMs}
end
local oldest = redis.call('ZRANGE', hk, 0, 0, 'WITHSCORES')
local left = ttl
if oldest[2] then left = tonumber(oldest[2]) + ttl - now end
return {hits, left, 0, 0}
`;

/**
 * Throttler storage shared by every API container through Redis (keys `thr:*`, they expire on their own).
 * Uses the app's one ioredis client. If Redis is not ready, errors or is slow, that request is counted
 * in memory instead (fail-open, warn log at most once a minute): a Redis problem never breaks a request.
 */
export class RedisThrottlerStorage implements ThrottlerStorage, OnApplicationShutdown {
  private readonly logger = new Logger('RedisThrottlerStorage');
  private readonly memory = new ThrottlerStorageService();
  private lastWarnAt = 0;
  private seq = 0;

  constructor(
    private readonly redis: () => Redis | null | undefined,
    private readonly now: () => number = () => Date.now(),
    private readonly timeoutMs = THROTTLE_REDIS_TIMEOUT_MS,
  ) {}

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    const client = this.redis();
    if (!client || client.status !== 'ready') {
      this.warn(`Redis not ready (${client?.status ?? 'none'}), counting in memory`);
      return this.memory.increment(key, ttl, limit, blockDuration, throttlerName);
    }
    try {
      const now = this.now();
      const member = `${now}-${process.pid}-${++this.seq}`;
      const raw = (await withTimeout(
        client.eval(THROTTLE_SCRIPT, 2, THROTTLE_PREFIX + key, `${THROTTLE_PREFIX}${key}:blk`, now, ttl, limit, blockDuration, member),
        this.timeoutMs,
        'throttler redis',
      )) as unknown[];
      const [hits, msToExpire, blocked, msToBlockExpire] = raw.map(Number);
      return {
        totalHits: hits,
        timeToExpire: Math.ceil(msToExpire / 1000),
        isBlocked: blocked === 1,
        timeToBlockExpire: Math.ceil(msToBlockExpire / 1000),
      };
    } catch (e) {
      this.warn(`Redis error (${(e as Error)?.message}), counting in memory`);
      return this.memory.increment(key, ttl, limit, blockDuration, throttlerName);
    }
  }

  private warn(msg: string) {
    const t = Date.now();
    if (t - this.lastWarnAt < WARN_EVERY_MS) return;
    this.lastWarnAt = t;
    this.logger.warn(msg);
  }

  onApplicationShutdown() {
    this.memory.onApplicationShutdown();
  }
}
