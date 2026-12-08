import { Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { isFcmFailure } from '../resilience/breakers';
import { isCircuitOpenError } from '../resilience/circuit-breaker';

export const FCM_RETRY_KEY = 'fcm:retry';
export const FCM_FAILED_KEY = 'fcm:failed';
/** Retries after the first failed send: 1, 5, 15 minutes. After the last one the job goes to `fcm:failed`. */
export const FCM_BACKOFF_MS = [60_000, 300_000, 900_000];
export const FCM_MAX_RETRIES = FCM_BACKOFF_MS.length;
export const FCM_RETRY_CAP = 5000;
export const FCM_FAILED_CAP = 1000;

/** FCM message without the token (title, body, data, android options). */
export type FcmMessage = Record<string, unknown>;

export interface FcmRetryJob {
  token: string;
  payload: FcmMessage;
  /** Retries already done (0 = only the first send failed). */
  attempt: number;
  /** Epoch ms; not retried before this. */
  nextAt: number;
}

const STALE_TOKEN_CODES = new Set([
  'messaging/invalid-registration-token',
  'messaging/registration-token-not-registered',
]);

export function isStaleTokenError(e: unknown): boolean {
  return STALE_TOKEN_CODES.has(String((e as { code?: unknown } | null)?.code ?? ''));
}

/** Worth trying again later: breaker open, timeout, FCM server error. Not: bad / dead token, bad payload. */
export function isRetryableFcmError(e: unknown): boolean {
  return isCircuitOpenError(e) || isFcmFailure(e);
}

export interface FcmRetryDeps {
  /** Redis client, or null when there is none. */
  redis: () => Redis | null;
  /** One send through breaker + timeout; throws the FCM error. */
  send: (token: string, payload: FcmMessage) => Promise<unknown>;
  /** Called for a dead token so it is removed from the DB. */
  dropToken: (token: string) => Promise<void>;
  /** True while the FCM breaker rejects calls: the round sends nothing. */
  breakerOpen: () => boolean;
  now?: () => number;
}

/**
 * Pushes that failed for a passing reason wait in the Redis list `fcm:retry` and are retried by a minute cron
 * (same idea as video-worker: retry list + failed list). Redis trouble is only logged; nothing here throws.
 */
export class FcmRetryQueue {
  private readonly logger = new Logger('FcmRetryQueue');
  private readonly now: () => number;
  private running = false;

  constructor(private readonly deps: FcmRetryDeps) {
    this.now = deps.now ?? Date.now;
  }

  private client(): Redis | null {
    const r = this.deps.redis();
    return r && r.status === 'ready' ? r : null;
  }

  /** Queue a push whose first send failed. Never throws. */
  async enqueue(token: string, payload: FcmMessage): Promise<boolean> {
    const r = this.client();
    if (!r) {
      this.logger.warn(`Redis not ready: push to ${token.slice(0, 10)}... dropped`);
      return false;
    }
    try {
      if ((await r.llen(FCM_RETRY_KEY)) >= FCM_RETRY_CAP) {
        this.logger.warn(`fcm:retry full (${FCM_RETRY_CAP}): push dropped`);
        return false;
      }
      const job: FcmRetryJob = { token, payload, attempt: 0, nextAt: this.now() + FCM_BACKOFF_MS[0] };
      await r.lpush(FCM_RETRY_KEY, JSON.stringify(job));
      return true;
    } catch (e) {
      this.logger.warn(`fcm:retry enqueue failed: ${String((e as Error)?.message ?? e)}`);
      return false;
    }
  }

  /** One cron round: retry every job that is due. Returns counts for logs / tests. */
  async processDue(): Promise<{ sent: number; requeued: number; failed: number; dropped: number }> {
    const out = { sent: 0, requeued: 0, failed: 0, dropped: 0 };
    if (this.running || this.deps.breakerOpen()) return out;
    const r = this.client();
    if (!r) return out;
    this.running = true;
    const later: string[] = [];
    try {
      // Look at each job once: oldest first (RPOP from the tail), not-yet-due ones go back at the end.
      let n = Math.min(await r.llen(FCM_RETRY_KEY), FCM_RETRY_CAP);
      while (n-- > 0) {
        const raw = await r.rpop(FCM_RETRY_KEY);
        if (!raw) break;
        let job: FcmRetryJob;
        try {
          job = JSON.parse(raw);
        } catch {
          continue;
        }
        if (job.nextAt > this.now()) {
          later.push(raw);
          continue;
        }
        if (this.deps.breakerOpen()) {
          later.push(raw);
          break;
        }
        try {
          await this.deps.send(job.token, job.payload);
          out.sent++;
        } catch (e) {
          if (isCircuitOpenError(e)) {
            later.push(raw); // not an attempt; try next round
            break;
          }
          if (isStaleTokenError(e)) {
            await this.deps.dropToken(job.token).catch(() => undefined);
            out.dropped++;
            continue;
          }
          const next: FcmRetryJob = { ...job, attempt: job.attempt + 1 };
          if (isRetryableFcmError(e) && next.attempt < FCM_MAX_RETRIES) {
            next.nextAt = this.now() + FCM_BACKOFF_MS[next.attempt];
            later.push(JSON.stringify(next));
            out.requeued++;
          } else {
            await this.toFailed(r, next, e);
            out.failed++;
          }
        }
      }
    } catch (e) {
      this.logger.warn(`fcm:retry round failed: ${String((e as Error)?.message ?? e)}`);
    } finally {
      if (later.length) {
        // LPUSH puts them at the head, so jobs still waiting in the list are retried first next round.
        await r.lpush(FCM_RETRY_KEY, ...later).catch((e: Error) =>
          this.logger.warn(`fcm:retry requeue of ${later.length} failed: ${e.message}`),
        );
      }
      this.running = false;
    }
    if (out.sent || out.failed || out.dropped) this.logger.log(`fcm:retry round ${JSON.stringify(out)}`);
    return out;
  }

  private async toFailed(r: Redis, job: FcmRetryJob, e: unknown) {
    const reason = String((e as { code?: unknown; message?: unknown })?.code || (e as Error)?.message || e);
    this.logger.warn(`push to ${job.token.slice(0, 10)}... failed after ${job.attempt} retries: ${reason}`);
    try {
      await r.lpush(FCM_FAILED_KEY, JSON.stringify({ ...job, reason, failedAt: this.now() }));
      await r.ltrim(FCM_FAILED_KEY, 0, FCM_FAILED_CAP - 1);
    } catch (err) {
      this.logger.warn(`fcm:failed write failed: ${String((err as Error)?.message ?? err)}`);
    }
  }
}
