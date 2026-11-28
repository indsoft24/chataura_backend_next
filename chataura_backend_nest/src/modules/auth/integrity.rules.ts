/** Turns Google's decoded Play Integrity payload into a pass/fail with a short reason. Pure, so it is unit-tested. */
export interface IntegrityPayload {
  requestDetails?: { requestPackageName?: string; nonce?: string; timestampMillis?: string };
  appIntegrity?: { appRecognitionVerdict?: string; packageName?: string; certificateSha256Digest?: string[] };
  deviceIntegrity?: { deviceRecognitionVerdict?: string[] };
}

export interface IntegrityExpect {
  nonce: string;
  packageName: string;
  /** Base64url SHA-256 of the signing cert(s). Empty = skip the check. */
  certDigests: string[];
  nowMs: number;
  maxAgeMs: number;
}

export function judgeIntegrity(p: IntegrityPayload | null | undefined, e: IntegrityExpect): { ok: boolean; reason: string } {
  if (!p) return { ok: false, reason: 'no_payload' };
  const t = Number(p.requestDetails?.timestampMillis);
  if (!Number.isFinite(t) || Math.abs(e.nowMs - t) > e.maxAgeMs) return { ok: false, reason: 'stale' };
  if (p.requestDetails?.nonce !== e.nonce) return { ok: false, reason: 'nonce_mismatch' };
  if (p.requestDetails?.requestPackageName !== e.packageName) return { ok: false, reason: 'wrong_package' };
  if (p.appIntegrity?.appRecognitionVerdict !== 'PLAY_RECOGNIZED') return { ok: false, reason: 'app_not_recognized' };
  if (e.certDigests.length && !(p.appIntegrity.certificateSha256Digest ?? []).some((d) => e.certDigests.includes(d))) {
    return { ok: false, reason: 'wrong_cert' };
  }
  if (!(p.deviceIntegrity?.deviceRecognitionVerdict ?? []).includes('MEETS_DEVICE_INTEGRITY')) {
    return { ok: false, reason: 'device_not_genuine' };
  }
  return { ok: true, reason: 'ok' };
}
