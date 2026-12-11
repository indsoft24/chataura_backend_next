import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { GoogleAuth } from 'google-auth-library';
import { RedisService } from '../../common/redis/redis.service';
import { judgeIntegrity, type IntegrityPayload } from './integrity.rules';

const NONCE_TTL_S = 300;
const key = (n: string) => `integrity:nonce:${n}`;

/**
 * Play Integrity: the app asks /auth/integrity-nonce, gets a token from Google bound to that nonce and sends it in
 * x-integrity-token + x-integrity-nonce on login/register/google. PLAY_INTEGRITY_MODE: off (default) | log | enforce.
 * "log" only writes a `integrity ...` line; "enforce" refuses a missing or failed check with 403.
 */
@Injectable()
export class IntegrityService {
  private readonly logger = new Logger(IntegrityService.name);
  private auth?: GoogleAuth;

  constructor(
    private readonly config: ConfigService,
    private readonly redis: RedisService,
  ) {}

  get mode(): 'off' | 'log' | 'enforce' {
    const m = this.config.get<string>('PLAY_INTEGRITY_MODE', 'off');
    return m === 'log' || m === 'enforce' ? m : 'off';
  }

  async newNonce(): Promise<{ nonce: string }> {
    const nonce = randomBytes(24).toString('base64url');
    await this.redis.getClient().set(key(nonce), '1', 'EX', NONCE_TTL_S);
    return { nonce };
  }

  private googleAuth(): GoogleAuth {
    if (!this.auth) {
      const path = this.config.get<string>('PLAY_INTEGRITY_CREDENTIALS') ?? this.config.get<string>('FIREBASE_CREDENTIALS');
      this.auth = new GoogleAuth({
        credentials: path ? JSON.parse(readFileSync(path, 'utf8')) : undefined,
        scopes: ['https://www.googleapis.com/auth/playintegrity'],
      });
    }
    return this.auth;
  }

  private async decode(token: string, pkg: string): Promise<IntegrityPayload> {
    const client = await this.googleAuth().getClient();
    const res = await client.request<{ tokenPayloadExternal?: IntegrityPayload }>({
      url: `https://playintegrity.googleapis.com/v1/${pkg}:decodeIntegrityToken`,
      method: 'POST',
      data: { integrity_token: token },
      timeout: 8000,
    });
    return res.data.tokenPayloadExternal ?? {};
  }

  /**
   * Accounts that may sign in without Play proof (owner / client test APKs): PLAY_INTEGRITY_ALLOW_EMAILS, comma-separated.
   * Safe to decide before sign-in: the password or the Google token is still checked afterwards.
   */
  private allowed(email?: string | null): boolean {
    const e = (email ?? '').trim().toLowerCase();
    if (!e) return false;
    const list = (this.config.get<string>('PLAY_INTEGRITY_ALLOW_EMAILS', '') ?? '').split(',').map((s) => s.trim().toLowerCase());
    return list.includes(e);
  }

  /** Never throws in log mode. In enforce mode throws 403 unless the check passed. */
  async check(endpoint: string, token?: string, nonce?: string, ip?: string | null, deviceId?: string | null, email?: string | null): Promise<void> {
    const mode = this.mode;
    if (mode === 'off') return;
    if (this.allowed(email)) {
      this.logger.log(`integrity ${JSON.stringify({ endpoint, ok: true, reason: 'allow_listed', mode, ip: ip ?? null, device: deviceId ?? null })}`);
      return;
    }
    let ok = false;
    let reason = 'missing';
    try {
      if (token && nonce) {
        // one use only: a replayed or made-up nonce is gone from Redis
        const had = await this.redis.getClient().del(key(nonce));
        if (!had) reason = 'unknown_nonce';
        else {
          const pkg = this.config.get<string>('PLAY_INTEGRITY_PACKAGE', 'com.chataura.app');
          const certs = (this.config.get<string>('PLAY_INTEGRITY_CERT_SHA256', '') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
          const v = judgeIntegrity(await this.decode(token, pkg), { nonce, packageName: pkg, certDigests: certs, nowMs: Date.now(), maxAgeMs: 10 * 60_000 });
          ok = v.ok;
          reason = v.reason;
        }
      }
    } catch (e) {
      reason = 'google_error';
      this.logger.warn(`decode failed: ${String(e).slice(0, 200)}`);
    }
    this.logger.log(`integrity ${JSON.stringify({ endpoint, ok, reason, mode, ip: ip ?? null, device: deviceId ?? null })}`);
    // a Google outage must not lock everyone out: only a real verdict (or missing proof) blocks
    if (mode === 'enforce' && !ok && reason !== 'google_error') {
      throw new ForbiddenException({ code: 'INTEGRITY_FAILED', message: 'This app could not be verified. Install ChatAura from Google Play.' });
    }
  }
}
