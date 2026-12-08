import { isTimeoutError, TimeoutError, withTimeout } from './with-timeout';

describe('withTimeout', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('returns the result when the call finishes in time', async () => {
    const p = withTimeout(new Promise((r) => setTimeout(() => r('ok'), 50)), 100, 'x');
    jest.advanceTimersByTime(50);
    await expect(p).resolves.toBe('ok');
  });

  it('rejects with TimeoutError when the call is too slow', async () => {
    const p = withTimeout(new Promise(() => undefined), 100, 'Razorpay');
    jest.advanceTimersByTime(100);
    await expect(p).rejects.toBeInstanceOf(TimeoutError);
    await expect(p).rejects.toThrow('Razorpay timed out after 100 ms');
  });

  it('passes the call\'s own error through', async () => {
    const p = withTimeout(() => Promise.reject(new Error('boom')), 100, 'x');
    await expect(p).rejects.toThrow('boom');
  });

  it('clears its timer once settled', async () => {
    await withTimeout(Promise.resolve(1), 100, 'x');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('isTimeoutError knows its own error and AbortSignal.timeout errors', () => {
    expect(isTimeoutError(new TimeoutError('x', 1))).toBe(true);
    expect(isTimeoutError(Object.assign(new Error('t'), { name: 'TimeoutError' }))).toBe(true);
    expect(isTimeoutError(new Error('other'))).toBe(false);
    expect(isTimeoutError(null)).toBe(false);
  });
});
