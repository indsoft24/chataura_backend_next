import { Logger } from '@nestjs/common';
import { CircuitBreaker, CircuitOpenError, isServiceFailure } from './circuit-breaker';
import { isFcmFailure, isSmtpFailure } from './breakers';
import { TimeoutError } from './with-timeout';

describe('CircuitBreaker', () => {
  let t = 0;
  const now = () => t;
  const ok = () => Promise.resolve('ok');
  const boom = () => Promise.reject(new Error('down'));
  const make = () => new CircuitBreaker('test', { failureThreshold: 5, cooldownMs: 30_000, now });

  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterAll(() => jest.restoreAllMocks());
  beforeEach(() => (t = 0));

  async function fail(b: CircuitBreaker, n: number) {
    for (let i = 0; i < n; i++) await expect(b.exec(boom)).rejects.toThrow('down');
  }

  it('stays closed below 5 straight failures; a success resets the count', async () => {
    const b = make();
    await fail(b, 4);
    await expect(b.exec(ok)).resolves.toBe('ok');
    await fail(b, 4);
    expect(b.state).toBe('closed');
  });

  it('opens after 5 straight failures and then fails fast without calling', async () => {
    const b = make();
    await fail(b, 5);
    expect(b.state).toBe('open');
    const fn = jest.fn(ok);
    await expect(b.exec(fn)).rejects.toBeInstanceOf(CircuitOpenError);
    expect(fn).not.toHaveBeenCalled();
  });

  it('counts timeouts as failures', async () => {
    const b = make();
    for (let i = 0; i < 5; i++) {
      await expect(b.exec(() => Promise.reject(new TimeoutError('x', 1)))).rejects.toBeInstanceOf(TimeoutError);
    }
    expect(b.state).toBe('open');
  });

  it('does not count 4xx answers', async () => {
    const b = make();
    const bad = { statusCode: 400, error: { code: 'BAD_REQUEST_ERROR' } };
    for (let i = 0; i < 10; i++) await expect(b.exec(() => Promise.reject(bad))).rejects.toBe(bad);
    expect(b.state).toBe('closed');
  });

  it('after 30s lets exactly one probe through (half-open); success closes', async () => {
    const b = make();
    await fail(b, 5);
    t = 29_999;
    await expect(b.exec(ok)).rejects.toBeInstanceOf(CircuitOpenError);
    t = 30_000;
    let release!: (v: string) => void;
    const probe = b.exec(() => new Promise<string>((r) => (release = r)));
    expect(b.state).toBe('half_open');
    const other = jest.fn(ok);
    await expect(b.exec(other)).rejects.toBeInstanceOf(CircuitOpenError);
    expect(other).not.toHaveBeenCalled();
    release('ok');
    await expect(probe).resolves.toBe('ok');
    expect(b.state).toBe('closed');
    await expect(b.exec(ok)).resolves.toBe('ok');
  });

  it('a failed probe opens it again for a new 30s', async () => {
    const b = make();
    await fail(b, 5);
    t = 30_000;
    await fail(b, 1);
    expect(b.state).toBe('open');
    t = 59_999;
    await expect(b.exec(ok)).rejects.toBeInstanceOf(CircuitOpenError);
    t = 60_000;
    await expect(b.exec(ok)).resolves.toBe('ok');
    expect(b.state).toBe('closed');
  });

  it('a 4xx probe answer closes it (service is reachable)', async () => {
    const b = make();
    await fail(b, 5);
    t = 30_000;
    await expect(b.exec(() => Promise.reject({ statusCode: 404 }))).rejects.toEqual({ statusCode: 404 });
    expect(b.state).toBe('closed');
  });

  it('logs every state change', async () => {
    const warn = Logger.prototype.warn as jest.Mock;
    const log = Logger.prototype.log as jest.Mock;
    warn.mockClear();
    log.mockClear();
    const b = make();
    await fail(b, 5);
    t = 30_000;
    await b.exec(ok);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('closed -> open'));
    expect(log).toHaveBeenCalledWith('open -> half_open');
    expect(log).toHaveBeenCalledWith('half_open -> closed');
  });
});

describe('failure rules', () => {
  it('default: errors and 5xx count, 4xx does not', () => {
    expect(isServiceFailure(new Error('ECONNRESET'))).toBe(true);
    expect(isServiceFailure({ statusCode: 502 })).toBe(true);
    expect(isServiceFailure({ statusCode: 400 })).toBe(false);
    expect(isServiceFailure({ status: 401 })).toBe(false);
  });

  it('FCM: bad token does not count, server errors and timeouts do', () => {
    expect(isFcmFailure({ code: 'messaging/registration-token-not-registered' })).toBe(false);
    expect(isFcmFailure({ code: 'messaging/server-unavailable' })).toBe(true);
    expect(isFcmFailure(new TimeoutError('FCM send', 1))).toBe(true);
  });

  it('SMTP: bad address does not count, connection errors do', () => {
    expect(isSmtpFailure({ code: 'EENVELOPE' })).toBe(false);
    expect(isSmtpFailure({ responseCode: 550 })).toBe(false);
    expect(isSmtpFailure({ code: 'ECONNECTION' })).toBe(true);
    expect(isSmtpFailure({ code: 'EAUTH', responseCode: 535 })).toBe(true);
  });
});
