import { CircuitBreaker, isServiceFailure } from './circuit-breaker';
import { isTimeoutError } from './with-timeout';

/** FCM answers that are about one token or message, not FCM being down. */
const FCM_REQUEST_ERRORS = new Set([
  'messaging/invalid-registration-token',
  'messaging/registration-token-not-registered',
  'messaging/invalid-argument',
  'messaging/invalid-recipient',
  'messaging/invalid-payload',
  'messaging/payload-size-limit-exceeded',
  'messaging/device-message-rate-exceeded',
]);

export function isFcmFailure(e: unknown): boolean {
  if (isTimeoutError(e)) return true;
  const code = String((e as { code?: unknown } | null)?.code ?? '');
  return !FCM_REQUEST_ERRORS.has(code);
}

/** SMTP answers about a bad address (not the mail server being down). */
export function isSmtpFailure(e: unknown): boolean {
  if (isTimeoutError(e)) return true;
  const o = e as { code?: unknown; responseCode?: unknown } | null;
  if (o?.code === 'EENVELOPE') return false;
  return ![501, 550, 551, 553].includes(Number(o?.responseCode));
}

/** One breaker per outside service, shared by every caller in this process. */
export const breakers = {
  razorpay: new CircuitBreaker('razorpay', { isFailure: isServiceFailure }),
  fcm: new CircuitBreaker('fcm', { isFailure: isFcmFailure }),
  smtp: new CircuitBreaker('smtp', { isFailure: isSmtpFailure }),
  google: new CircuitBreaker('google-tokeninfo', { isFailure: isServiceFailure }),
};
