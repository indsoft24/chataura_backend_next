import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { isTimeoutError } from './with-timeout';

export type CircuitState = 'closed' | 'open' | 'half_open';

/** Thrown without calling the outside service while its breaker is open. */
export class CircuitOpenError extends Error {
  constructor(readonly breaker: string) {
    super(`${breaker} circuit is open`);
    this.name = 'CircuitOpenError';
  }
}

export function isCircuitOpenError(e: unknown): e is CircuitOpenError {
  return e instanceof CircuitOpenError;
}

/** What the app gets while a breaker is open. */
export function serviceBusy(): ServiceUnavailableException {
  return new ServiceUnavailableException({
    success: false,
    error: { code: 'SERVICE_BUSY', message: 'Service busy, try again' },
  });
}

/** HTTP status of an outside-call error, if it carries one (Razorpay: statusCode, fetch-like: status). */
function httpStatus(e: unknown): number | undefined {
  const o = e as { statusCode?: unknown; status?: unknown; error?: { statusCode?: unknown } } | null;
  const s = o?.statusCode ?? o?.error?.statusCode ?? o?.status;
  const n = typeof s === 'string' ? Number(s) : s;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
}

/**
 * Default rule: a timeout or any error counts as the service failing, except a 4xx answer
 * (bad token, bad payment id): the service is up, the request was wrong.
 */
export function isServiceFailure(e: unknown): boolean {
  if (isTimeoutError(e)) return true;
  const s = httpStatus(e);
  return !(s !== undefined && s >= 400 && s < 500);
}

export interface CircuitBreakerOptions {
  /** Straight failures that open the breaker. Default 5. */
  failureThreshold?: number;
  /** How long it stays open before one probe call is let through. Default 30 s. */
  cooldownMs?: number;
  /** Which errors count as the service failing. Default isServiceFailure. */
  isFailure?: (e: unknown) => boolean;
  now?: () => number;
}

/**
 * Small in-process circuit breaker.
 * closed: calls go through; `failureThreshold` straight failures → open.
 * open: calls fail at once with CircuitOpenError; after `cooldownMs` the next call is the probe.
 * half_open: only the probe goes through (others fail at once); success → closed, failure → open again.
 */
export class CircuitBreaker {
  private readonly logger: Logger;
  private readonly threshold: number;
  private readonly cooldownMs: number;
  private readonly isFailure: (e: unknown) => boolean;
  private readonly now: () => number;

  private _state: CircuitState = 'closed';
  private failures = 0;
  private openedAt = 0;
  private probeInFlight = false;

  constructor(readonly name: string, opts: CircuitBreakerOptions = {}) {
    this.logger = new Logger(`CircuitBreaker:${name}`);
    this.threshold = opts.failureThreshold ?? 5;
    this.cooldownMs = opts.cooldownMs ?? 30_000;
    this.isFailure = opts.isFailure ?? isServiceFailure;
    this.now = opts.now ?? Date.now;
  }

  get state(): CircuitState {
    return this._state;
  }

  /** True while calls would fail at once (open and still cooling down, or a probe is running). */
  get isOpen(): boolean {
    if (this._state === 'open') return this.now() - this.openedAt < this.cooldownMs;
    return this._state === 'half_open' && this.probeInFlight;
  }

  async exec<T>(fn: () => Promise<T>): Promise<T> {
    let probe = false;
    if (this._state === 'open') {
      if (this.now() - this.openedAt < this.cooldownMs) throw new CircuitOpenError(this.name);
      this.setState('half_open');
    }
    if (this._state === 'half_open') {
      if (this.probeInFlight) throw new CircuitOpenError(this.name);
      this.probeInFlight = true;
      probe = true;
    }

    try {
      const result = await fn();
      this.onSuccess(probe);
      return result;
    } catch (e) {
      if (this.isFailure(e)) this.onFailure(probe);
      else this.onSuccess(probe);
      throw e;
    } finally {
      if (probe) this.probeInFlight = false;
    }
  }

  private onSuccess(probe: boolean) {
    if (probe) {
      this.failures = 0;
      this.setState('closed');
    } else if (this._state === 'closed') {
      this.failures = 0;
    }
  }

  private onFailure(probe: boolean) {
    if (probe) {
      this.open();
    } else if (this._state === 'closed') {
      this.failures++;
      if (this.failures >= this.threshold) this.open();
    }
  }

  private open() {
    this.openedAt = this.now();
    this.failures = 0;
    this.setState('open');
  }

  private setState(next: CircuitState) {
    if (next === this._state) return;
    const prev = this._state;
    this._state = next;
    const msg = `${prev} -> ${next}`;
    if (next === 'open') this.logger.warn(`${msg} (calls fail fast for ${this.cooldownMs / 1000}s)`);
    else this.logger.log(msg);
  }
}
