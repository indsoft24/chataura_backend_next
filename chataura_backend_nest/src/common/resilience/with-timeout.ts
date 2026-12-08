/** Thrown when an outside call (Razorpay, FCM, Google, SMTP, R2) takes longer than its limit. */
export class TimeoutError extends Error {
  constructor(readonly label: string, readonly ms: number) {
    super(`${label} timed out after ${ms} ms`);
    this.name = 'TimeoutError';
  }
}

export function isTimeoutError(e: unknown): boolean {
  return e instanceof TimeoutError || (e as { name?: string } | null)?.name === 'TimeoutError';
}

/**
 * Rejects with TimeoutError if `work` has not settled within `ms`. The outside call itself is not
 * cancelled (most SDKs cannot be), only the caller stops waiting; a late result is ignored.
 */
export function withTimeout<T>(work: Promise<T> | (() => Promise<T>), ms: number, label: string): Promise<T> {
  const promise = typeof work === 'function' ? work() : work;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(label, ms)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
