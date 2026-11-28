import { judgeIntegrity, type IntegrityPayload } from './integrity.rules';

const now = 1_000_000_000_000;
const good: IntegrityPayload = {
  requestDetails: { requestPackageName: 'com.chataura.app', nonce: 'n1', timestampMillis: String(now - 1000) },
  appIntegrity: { appRecognitionVerdict: 'PLAY_RECOGNIZED', certificateSha256Digest: ['abc'] },
  deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
};
const exp = { nonce: 'n1', packageName: 'com.chataura.app', certDigests: [], nowMs: now, maxAgeMs: 600_000 };

describe('judgeIntegrity', () => {
  it('passes a genuine app on a genuine device', () => expect(judgeIntegrity(good, exp).ok).toBe(true));
  it('refuses a missing payload', () => expect(judgeIntegrity(null, exp).reason).toBe('no_payload'));
  it('refuses a replayed token (other nonce)', () => expect(judgeIntegrity(good, { ...exp, nonce: 'n2' }).reason).toBe('nonce_mismatch'));
  it('refuses an old token', () => expect(judgeIntegrity(good, { ...exp, nowMs: now + 3_600_000 }).reason).toBe('stale'));
  it('refuses a repackaged app', () =>
    expect(judgeIntegrity({ ...good, appIntegrity: { appRecognitionVerdict: 'UNRECOGNIZED_VERSION' } }, exp).reason).toBe('app_not_recognized'));
  it('refuses an emulator / rooted device', () =>
    expect(judgeIntegrity({ ...good, deviceIntegrity: { deviceRecognitionVerdict: [] } }, exp).reason).toBe('device_not_genuine'));
  it('checks the signing cert only when configured', () => {
    expect(judgeIntegrity(good, { ...exp, certDigests: ['zzz'] }).reason).toBe('wrong_cert');
    expect(judgeIntegrity(good, { ...exp, certDigests: ['abc'] }).ok).toBe(true);
  });
});
