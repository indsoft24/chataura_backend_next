import { withUniqueDisplayId } from '../user/display-id';
import { OnlinePresenceService } from '../../common/presence/online-presence.service';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { randomBytes } from 'crypto';
import { PrismaService } from '../../common/prisma/prisma.service';
import { userForApi } from '../user/user.serializer';
import { UserService } from '../user/user.service';
import { OtpService } from './otp.service';
import { Panel2faService } from './panel-2fa.service';
import { REFERRAL_REJECTIONS } from '../user/referral.rules';
import { DEVICE_BANNED_SESSION, canonicalEmail, phoneIds } from './device-ban.rules';

type ReferralOutcome =
  | { status: 'none' }
  | { status: 'applied'; coins: number }
  | { status: 'rejected'; reason: string; message: string };
import { TokenService } from './token.service';
import { isTimeoutError } from '../../common/resilience/with-timeout';
import { breakers } from '../../common/resilience/breakers';
import { isCircuitOpenError, serviceBusy } from '../../common/resilience/circuit-breaker';
import { TestDevicesService } from '../user/test-devices.service';
import {
  ChangePasswordRequestDto,
  ChangePasswordVerifyDto,
  ForgotPasswordDto,
  GoogleLoginDto,
  LoginDto,
  RefreshTokenDto,
  RegisterDto,
  ResetPasswordDto,
  VerifyEmailOtpDto,
} from './dto/auth.dto';
import { User } from '@prisma/client';
import { RedisService } from '../../common/redis/redis.service';
import { isDisposableEmail, SIGNUPS_PER_IP_PER_DAY } from './signup-guard';
import { canCreateAccount, canUseDevice, PANEL_SESSION, readMaxAccountsPerDevice } from './session.rules';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: TokenService,
    private readonly otp: OtpService,
    private readonly p2fa: Panel2faService,
    private readonly config: ConfigService,
    private readonly online: OnlinePresenceService,
    private readonly users: UserService,
    private readonly redis: RedisService,
    private readonly testDevices: TestDevicesService,
  ) {}

  async register(dto: RegisterDto, deviceId: string | null = null, ip: string | null = null, drmId: string | null = null) {
    const email = dto.email.toLowerCase();
    if (isDisposableEmail(email)) {
      throw new BadRequestException({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          errors: { email: ['Temporary email addresses are not allowed. Please use your real email.'] },
        },
      });
    }
    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing) {
      throw new BadRequestException({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          errors: { email: ['The email has already been taken.'] },
        },
      });
    }

    const invitedBy = await this.resolveReferrerId(
      dto.referral_code ?? dto.invite_code,
    );

    await this.assertDeviceNotBanned(deviceId, drmId);
    await this.assertEmailNotBanned(email);
    await this.assertDeviceCanCreateAccount(deviceId, drmId);
    await this.assertIpSignupCap(ip);

    const displayName = dto.display_name ?? dto.name ?? email.split('@')[0];
    const passwordHash = await bcrypt.hash(dto.password, 10);
    const inviteCode = await this.uniqueInviteCode();

    const user = await withUniqueDisplayId(this.prisma, (displayId) => this.prisma.user.create({
      data: {
        email,
        password: passwordHash,
        name: displayName,
        displayName,
        inviteCode,
        displayId,
        invitedBy,
        country: dto.country ?? null,
        lastClientCountry: dto.country ?? null,
        level: 1,
        exp: 0,
        xp: 0,
      },
    }));

    await this.recordDevice(user.id, deviceId, drmId);
    let referral = this.noReferral(dto.referral_code ?? dto.invite_code, invitedBy);
    if (invitedBy) {
      referral = await this.grantReferralCoins(user.id, invitedBy);
      // Also grant the standard signup bonus for the new user (idempotent via ledger check below).
      await this.grantSignupBonus(user.id);
    }

    return { ...(await this.authPayload(user)), referral };
  }

  async login(
    dto: LoginDto,
    deviceId: string | null = null,
    panel = false,
    trustToken: string | null = null,
    drmId: string | null = null,
  ) {
    const panelEmail = panel ? (dto.email ?? '').toLowerCase() : '';
    if (panel) await this.p2fa.guardPassword(panelEmail);
    const user = await this.prisma.user.findFirst({
      where: {
        OR: [
          ...(dto.email ? [{ email: dto.email.toLowerCase() }] : []),
          ...(dto.phone ? [{ phone: dto.phone }] : []),
        ],
      },
    });

    if (!user || !(await bcrypt.compare(dto.password, user.password))) {
      if (panel) await this.p2fa.passwordFailed(panelEmail);
      throw new UnauthorizedException({
        success: false,
        error: {
          code: 'INVALID_CREDENTIALS',
          message: 'Invalid phone/email or password',
        },
      });
    }

    this.assertAccountActive(user);

    if (dto.country) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: {
          lastClientCountry: dto.country,
          country: user.country ?? dto.country,
        },
      });
    }

    if (panel) {
      await this.p2fa.passwordOk(panelEmail);
      this.assertPanelRole(user);
      // Password was right, but the panel also needs the emailed code unless this browser is trusted.
      if (this.p2fa.enabled() && !(await this.p2fa.isTrusted(user.id, trustToken))) {
        return this.p2fa.start(user);
      }
      return this.panelPayload(user);
    }
    await this.assertDeviceNotBanned(deviceId, drmId, user);
    await this.assertDeviceAllowsLogin(user, deviceId, drmId);
    await this.recordDevice(user.id, deviceId, drmId);
    return this.authPayload(user);
  }

  async google(dto: GoogleLoginDto, deviceId: string | null = null, ip: string | null = null, drmId: string | null = null) {
    const payload = await this.verifyGoogleIdToken(dto.id_token);
    if (!payload?.email) {
      throw new UnauthorizedException({
        success: false,
        error: {
          code: 'INVALID_ID_TOKEN',
          message: 'Invalid or expired Google ID token',
        },
      });
    }

    const email = String(payload.email).toLowerCase();
    let user = await this.prisma.user.findUnique({ where: { email } });
    let isNew = false;
    let referral: ReferralOutcome | undefined;

    if (!user) {
      isNew = true;
      await this.assertDeviceNotBanned(deviceId, drmId);
      await this.assertEmailNotBanned(email);
      await this.assertDeviceCanCreateAccount(deviceId, drmId);
      await this.assertIpSignupCap(ip);
      const name = String(payload.name ?? email);
      const passwordHash = await bcrypt.hash(
        randomBytes(24).toString('hex'),
        10,
      );
      const emailVerified =
        payload.email_verified === undefined
          ? true
          : Boolean(
              payload.email_verified === true ||
              payload.email_verified === 'true',
            );

      const invitedBy = await this.resolveReferrerId(
        dto.referral_code ?? dto.invite_code,
      );

      const inviteCode = await this.uniqueInviteCode();
      user = await withUniqueDisplayId(this.prisma, (displayId) => this.prisma.user.create({
        data: {
          email,
          name,
          displayName: name,
          avatarUrl: payload.picture ? String(payload.picture) : null,
          password: passwordHash,
          inviteCode,
          displayId,
          invitedBy,
          emailVerifiedAt: emailVerified ? new Date() : null,
          country: dto.country ?? null,
          lastClientCountry: dto.country ?? null,
        },
      }));

      await this.recordDevice(user.id, deviceId, drmId);
      referral = this.noReferral(dto.referral_code ?? dto.invite_code, invitedBy);
      if (invitedBy) {
        referral = await this.grantReferralCoins(user.id, invitedBy);
      }
      if (emailVerified) {
        await this.grantSignupBonus(user.id);
        user = (await this.prisma.user.findUnique({ where: { id: user.id } }))!;
      }
    } else {
      this.assertAccountActive(user);
      await this.assertDeviceNotBanned(deviceId, drmId, user);
      await this.assertDeviceAllowsLogin(user, deviceId, drmId);
      if (!user.emailVerifiedAt) {
        const verified =
          payload.email_verified === undefined
            ? true
            : Boolean(
                payload.email_verified === true ||
                payload.email_verified === 'true',
              );
        if (verified) {
          user = await this.prisma.user.update({
            where: { id: user.id },
            data: { emailVerifiedAt: new Date() },
          });
        }
      }
    }

    void isNew;
    await this.recordDevice(user.id, deviceId, drmId);
    return referral ? { ...(await this.authPayload(user)), referral } : this.authPayload(user);
  }

  async refresh(dto: RefreshTokenDto, deviceId: string | null = null, drmId: string | null = null) {
    const found = await this.tokens.verifyRefreshToken(dto.refresh_token);
    if (!found) {
      throw new UnauthorizedException({
        success: false,
        error: {
          code: 'INVALID_REFRESH_TOKEN',
          message: 'Invalid or expired refresh token',
        },
      });
    }
    const { user } = found;
    this.assertAccountActive(user);
    if (user.currentSessionId === DEVICE_BANNED_SESSION) throw this.deviceBanned();
    // A phone banned while this account was signed in on it cannot get new tokens.
    if (user.role !== 'admin' && (await this.isDeviceBanned(deviceId, drmId))) {
      await this.tokens.revokeRefreshToken(dto.refresh_token);
      throw this.deviceBanned();
    }

    let sessionId = found.sessionId;
    if (sessionId == null && user.currentSessionId == null) {
      // Token from before single-session: the first phone to refresh claims the account.
      sessionId = await this.tokens.startSession(user.id);
    } else if (sessionId == null || sessionId !== user.currentSessionId) {
      await this.tokens.revokeRefreshToken(dto.refresh_token);
      throw this.sessionReplaced();
    }

    if (dto.country) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { lastClientCountry: dto.country },
      });
    }

    const access_token = this.tokens.generateAccessToken(user, sessionId);
    const refresh_token = await this.tokens.generateRefreshToken(user, sessionId);
    void this.online.touch(user.id);
    return {
      access_token,
      refresh_token,
      expires_in: this.tokens.getAccessExpiresIn(),
    };
  }

  async logout(dto: RefreshTokenDto) {
    const owner = await this.tokens.userIdForRefreshToken(dto.refresh_token);
    await this.tokens.revokeRefreshToken(dto.refresh_token);
    if (owner) {
      await this.tokens.endSession(owner.userId, owner.sessionId);
      await this.online.markOffline(owner.userId);
    }
    return { message: 'Logged out successfully' };
  }

  async sendEmailOtp(userId: bigint) {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
    });
    if (!user.email) {
      throw new BadRequestException({
        success: false,
        error: { code: 'NO_EMAIL', message: 'User has no email address' },
      });
    }

    const code = this.otp.generateOtp();
    await this.otp.store(
      `email_otp:email_verification:${userId}`,
      code,
      15 * 60,
    );
    const result = await this.otp.sendEmail(user.email, code);
    const isProd = this.config.get<string>('NODE_ENV') === 'production';
    return !isProd && result.devOtp
      ? { message: 'OTP sent', dev_otp: result.devOtp }
      : null;
  }

  async verifyEmailOtp(userId: bigint, dto: VerifyEmailOtpDto) {
    const ok = await this.otp.verify(
      `email_otp:email_verification:${userId}`,
      dto.otp,
    );
    if (!ok) {
      throw new BadRequestException({
        success: false,
        error: { code: 'INVALID_OTP', message: 'Invalid or expired OTP' },
      });
    }

    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
    });
    const wasVerified = !!user.emailVerifiedAt;
    await this.prisma.user.update({
      where: { id: userId },
      data: { emailVerifiedAt: new Date() },
    });

    if (!wasVerified) {
      const bonus = await this.grantSignupBonus(userId);
      if (bonus) return { signup_bonus: bonus };
    }
    return null;
  }

  async forgotPassword(dto: ForgotPasswordDto) {
    const email = dto.email.toLowerCase();
    const attempts = await this.otp.incrRate(
      `forgot_password_rate:${email}`,
      600,
    );
    if (attempts > 3) {
      throw new BadRequestException({
        success: false,
        error: {
          code: 'TOO_MANY_REQUESTS',
          message: 'Too many attempts. Please try again in 10 minutes.',
        },
      });
    }

    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user) {
      return { success: true, message: 'OTP sent to your email', _raw: true };
    }

    const code = this.otp.generateOtp();
    await this.otp.store(`email_otp:forgot_password:${email}`, code, 600);
    await this.otp.del(`reset_password_fails:${email}`);
    const result = await this.otp.sendEmail(this.p2fa.recipientsFor(user), code);
    const isProd = this.config.get<string>('NODE_ENV') === 'production';
    return {
      success: true,
      message: 'OTP sent to your email',
      ...(!isProd && result.devOtp ? { dev_otp: result.devOtp } : {}),
      _raw: true,
    };
  }

  async resetPassword(dto: ResetPasswordDto) {
    const email = dto.email.toLowerCase();
    const ok = await this.otp.verify(
      `email_otp:forgot_password:${email}`,
      dto.otp,
    );
    if (!ok) {
      // 5 wrong guesses burn the code, so a 6-digit code cannot be brute-forced inside its 10 minutes.
      if ((await this.otp.incrRate(`reset_password_fails:${email}`, 600)) >= 5) {
        await this.otp.del(`email_otp:forgot_password:${email}`);
      }
      return {
        success: false,
        message: 'Invalid or expired OTP',
        _raw: true,
        _status: 400,
      };
    }
    await this.otp.del(`reset_password_fails:${email}`);

    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user) {
      return {
        success: false,
        message: 'Invalid or expired OTP',
        _raw: true,
        _status: 400,
      };
    }

    await this.prisma.user.update({
      where: { id: user.id },
      data: { password: await bcrypt.hash(dto.password, 10) },
    });
    await this.p2fa.revokeAll(user.id);

    return {
      success: true,
      message: 'Password reset successfully',
      _raw: true,
    };
  }

  async changePasswordRequest(userId: bigint, dto: ChangePasswordRequestDto) {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
    });
    if (!user.email) {
      throw new BadRequestException({
        success: false,
        error: { code: 'NO_EMAIL', message: 'User has no email address' },
      });
    }

    const code = this.otp.generateOtp();
    const pendingHash = await bcrypt.hash(dto.new_password, 10);
    await this.otp.store(`email_otp:change_password:${userId}`, code, 600);
    await this.otp.store(`change_password_pending:${userId}`, pendingHash, 600);
    const result = await this.otp.sendEmail(this.p2fa.recipientsFor(user), code);
    const isProd = this.config.get('NODE_ENV') === 'production';
    return {
      success: true,
      message: 'OTP sent to your registered email',
      ...(!isProd && result.devOtp ? { dev_otp: result.devOtp } : {}),
      _raw: true,
    };
  }

  async changePasswordVerify(userId: bigint, dto: ChangePasswordVerifyDto) {
    const storedOtp = await this.otp.get(`email_otp:change_password:${userId}`);
    const pendingHash = await this.otp.get(`change_password_pending:${userId}`);
    if (!storedOtp || storedOtp !== dto.otp) {
      return {
        success: false,
        message: 'Invalid or expired OTP',
        _raw: true,
        _status: 400,
      };
    }
    if (
      !pendingHash ||
      !(await bcrypt.compare(dto.new_password, pendingHash))
    ) {
      await this.otp.del(`email_otp:change_password:${userId}`);
      await this.otp.del(`change_password_pending:${userId}`);
      return {
        success: false,
        message: 'Invalid or expired OTP',
        _raw: true,
        _status: 400,
      };
    }

    await this.prisma.user.update({
      where: { id: userId },
      data: { password: pendingHash },
    });
    await this.otp.del(`email_otp:change_password:${userId}`);
    await this.otp.del(`change_password_pending:${userId}`);
    await this.tokens.revokeAllForUser(userId);
    await this.p2fa.revokeAll(userId);

    return {
      success: true,
      message: 'Password changed successfully',
      _raw: true,
    };
  }

  private sessionReplaced() {
    return new UnauthorizedException({
      success: false,
      error: { code: 'SESSION_REPLACED', message: 'Your account was logged in on another device.' },
    });
  }

  /** One IP may open only a few new accounts a day (counted in Redis; Redis down = no cap, never a blocked signup). */
  private async assertIpSignupCap(ip: string | null) {
    if (!ip) return;
    let n = 0;
    try {
      const key = `signup:ip:${new Date().toISOString().slice(0, 10)}:${ip}`;
      const client = this.redis.getClient();
      n = await client.incr(key);
      if (n === 1) await client.expire(key, 86400);
    } catch {
      return;
    }
    if (n > SIGNUPS_PER_IP_PER_DAY) {
      throw new ForbiddenException({
        success: false,
        error: { code: 'TOO_MANY_SIGNUPS', message: 'Too many new accounts from this network today. Please try again tomorrow.' },
      });
    }
  }

  /** Either of the phone's ids (Android ID, MediaDrm id) is on the ban list. */
  private async isDeviceBanned(deviceId: string | null, drmId: string | null): Promise<boolean> {
    const ids = phoneIds(deviceId, drmId);
    if (ids.length === 0) return false;
    return (await this.prisma.bannedDevice.count({ where: { deviceId: { in: ids } } })) > 0;
  }

  private deviceBanned() {
    return new ForbiddenException({
      success: false,
      error: { code: 'ACCOUNT_SUSPENDED', message: 'This device has been banned.' },
    });
  }

  /** A banned phone cannot sign up or log in. Admin accounts are exempt so staff can never be locked out. */
  private async assertDeviceNotBanned(deviceId: string | null, drmId: string | null, user?: User) {
    if (user?.role === 'admin') return;
    if (await this.isDeviceBanned(deviceId, drmId)) throw this.deviceBanned();
  }

  /** A banned person's email (any Gmail dot / + variant of it) cannot open a new account. */
  private async assertEmailNotBanned(email: string) {
    const hit = await this.prisma.bannedEmail.findUnique({ where: { email: canonicalEmail(email) } });
    if (hit) {
      throw new ForbiddenException({
        success: false,
        error: { code: 'ACCOUNT_SUSPENDED', message: 'This account has been banned.' },
      });
    }
  }

  /** Normal accounts made on this phone so far; staff accounts never count. */
  private async assertDeviceCanCreateAccount(deviceId: string | null, drmId: string | null = null) {
    // Apps older than 1.6.0 send no device id; letting them sign up skipped the cap and the bonus check.
    if (!deviceId) {
      throw new ForbiddenException({
        success: false,
        error: { code: 'APP_UPDATE_REQUIRED', message: 'Please update Chat Aura from the Play Store to create a new account.' },
      });
    }
    if (await this.testDevices.isTestPhone(deviceId, drmId)) return; // team test phone (admin list)
    const max = await this.maxAccountsPerDevice();
    // Same phone seen under either id: a cloned app or re-signed APK gets a new Android ID but keeps the MediaDrm id.
    const rows = await this.prisma.authDevice.findMany({
      where: { OR: [{ deviceId }, ...(drmId ? [{ drmId }] : [])], user: { role: 'user' } },
      select: { userId: true },
      distinct: ['userId'],
    });
    const existing = rows.length;
    if (!canCreateAccount(existing, max)) {
      throw new ForbiddenException({
        success: false,
        error: {
          code: 'DEVICE_ACCOUNT_LIMIT',
          message: `This phone already has ${existing} accounts. Please log in to one of them.`,
        },
      });
    }
  }

  /** A phone already used by `max` other normal accounts cannot open a further one. */
  private async assertDeviceAllowsLogin(user: User, deviceId: string | null, drmId: string | null = null) {
    if (user.role !== 'user') return; // staff are never capped
    // No device id = no way to enforce the per-phone cap or ban list, so the account cannot be used.
    if (!deviceId) {
      throw new ForbiddenException({
        success: false,
        error: { code: 'APP_UPDATE_REQUIRED', message: 'Please update Chat Aura from the Play Store to log in.' },
      });
    }
    if (await this.testDevices.isTestPhone(deviceId, drmId)) return; // team test phone (admin list)
    const max = await this.maxAccountsPerDevice();
    const first = await this.prisma.authDevice.findMany({
      where: { deviceId, user: { role: 'user' } },
      orderBy: [{ firstSeenAt: 'asc' }, { id: 'asc' }],
      select: { userId: true },
      take: max,
    });
    if (!canUseDevice(user.id, first.map((d) => d.userId), max)) {
      throw new ForbiddenException({
        success: false,
        error: {
          code: 'DEVICE_ACCOUNT_LIMIT',
          message: `Only ${max} accounts can be used on one phone. Please log in to one of them.`,
        },
      });
    }
  }

  private async maxAccountsPerDevice() {
    const settings = await this.prisma.adminSetting.findUnique({ where: { id: 1 } });
    return readMaxAccountsPerDevice(settings?.extraSettings as Record<string, unknown> | null);
  }

  private async recordDevice(userId: bigint, deviceId: string | null, drmId: string | null = null) {
    if (!deviceId) return;
    await this.prisma.authDevice.upsert({
      where: { deviceId_userId: { deviceId, userId } },
      create: { deviceId, userId, drmId },
      update: { lastSeenAt: new Date(), ...(drmId ? { drmId } : {}) },
    });
  }

  /** Admin panel login: its own token channel, so it never logs the admin out of their phone. */
  private assertPanelRole(user: User) {
    if (user.role !== 'admin') {
      throw new ForbiddenException({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Admin role required' },
      });
    }
  }

  /** Second step: the emailed code. Optionally returns a trusted-browser secret for the cookie. */
  async panelOtpVerify(challengeId: string, code: string, trust: boolean, userAgent?: string) {
    const userId = await this.p2fa.verify(challengeId, code);
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new UnauthorizedException({ success: false, error: { code: 'INVALID_OTP', message: 'Invalid or expired code. Sign in again.' } });
    this.assertAccountActive(user);
    this.assertPanelRole(user);
    const trustToken = trust ? await this.p2fa.trust(user.id, userAgent) : null;
    return { payload: this.panelPayload(user), trustToken };
  }

  panelOtpResend(challengeId: string) {
    return this.p2fa.resend(challengeId);
  }

  private panelPayload(user: User) {
    this.assertPanelRole(user);
    return {
      user: userForApi(user),
      access_token: this.tokens.generateAccessToken(user, PANEL_SESSION),
      expires_in: this.tokens.getAccessExpiresIn(),
    };
  }

  private async authPayload(user: User) {
    const withFrame = await this.prisma.user.findUnique({
      where: { id: user.id },
      include: { selectedFrame: true, selectedRoleFrame: true },
    });
    const sessionId = await this.tokens.startSession(user.id);
    const access_token = this.tokens.generateAccessToken(user, sessionId);
    const refresh_token = await this.tokens.generateRefreshToken(user, sessionId);
    return {
      user: userForApi(withFrame ?? user, withFrame?.selectedFrame, withFrame?.selectedRoleFrame),
      access_token,
      refresh_token,
      expires_in: this.tokens.getAccessExpiresIn(),
    };
  }

  private assertAccountActive(user: User) {
    if (user.isSuspended || user.accountStatus === 'suspended') {
      throw new ForbiddenException({
        success: false,
        error: {
          code: 'ACCOUNT_SUSPENDED',
          message: 'Your account has been suspended.',
        },
      });
    }
    if (user.deletedAt || user.accountStatus === 'deleted') {
      throw new ForbiddenException({
        success: false,
        error: {
          code: 'ACCOUNT_DELETED',
          message: 'This account has been deleted.',
        },
      });
    }
  }

  /**
   * Resolve a referral/invite code to the referrer's id. Codes are lowercase hex, but
   * clients have sent them uppercased (caps keyboard) or padded — match trimmed and
   * case-insensitively so a valid code is never silently dropped at signup.
   */
  private async resolveReferrerId(
    rawCode: string | null | undefined,
  ): Promise<bigint | null> {
    const code = String(rawCode ?? '').trim();
    if (!code) return null;
    const referrer = await this.prisma.user.findFirst({
      where: { inviteCode: { equals: code, mode: 'insensitive' } },
      select: { id: true },
    });
    if (!referrer) {
      this.logger.warn(`Signup referral code not found: "${code}"`);
    }
    return referrer?.id ?? null;
  }

  private async uniqueInviteCode(): Promise<string> {
    for (let i = 0; i < 20; i++) {
      const code = randomBytes(4).toString('hex');
      const exists = await this.prisma.user.findUnique({
        where: { inviteCode: code },
      });
      if (!exists) return code;
    }
    return randomBytes(6).toString('hex');
  }

  private async grantSignupBonus(userId: bigint) {
    const coins = Number(this.config.get('SIGNUP_BONUS_COINS', '50'));
    if (coins <= 0) return null;
    if (!(await this.users.isFirstAccountOnDevice(userId))) return null;
    const already = await this.prisma.coinTransaction.findFirst({
      where: { userId, referenceId: `signup_bonus_${userId}` },
    });
    if (already) return null;
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        walletBalance: { increment: coins },
      },
    });
    await this.prisma.coinTransaction.create({
      data: {
        userId,
        type: 'BONUS',
        title: 'Signup bonus',
        coinAmount: BigInt(coins),
        balanceAfter: undefined,
        status: 'success',
        referenceId: `signup_bonus_${userId}`,
      },
    });
    return { coins, bonus_type: 'signup' };
  }

  /** A code was typed but matched nobody (or none was given). */
  private noReferral(rawCode: string | null | undefined, invitedBy: bigint | null): ReferralOutcome {
    return String(rawCode ?? '').trim() && !invitedBy
      ? { status: 'rejected', reason: 'invalid_code', message: 'This invite code was not found. Please check it and try again.' }
      : { status: 'none' };
  }

  /** Pays a signup referral. The result goes back to the app so a rejected invite is explained, never silent. */
  private async grantReferralCoins(inviteeId: bigint, referrerId: bigint): Promise<ReferralOutcome> {
    const check = await this.users.referralCheck(inviteeId, referrerId);
    if (check !== 'ok') {
      this.logger.warn(`Signup referral not paid: invitee ${inviteeId} inviter ${referrerId} reason ${check}`);
      // Unpaid invites must not count toward the referrer's total or milestone.
      await this.prisma.user.update({ where: { id: inviteeId }, data: { invitedBy: null } });
      return { status: 'rejected', reason: check, message: REFERRAL_REJECTIONS[check].message };
    }
    const paid = await this.prisma.$transaction((tx) => this.users.payReferral(tx, inviteeId, referrerId));
    return { status: 'applied', coins: paid.invitee_coins };
  }

  private async creditSpendable(
    userId: bigint,
    coins: number,
    type: string,
    title: string,
  ) {
    const u = await this.prisma.user.update({
      where: { id: userId },
      data: {
        walletBalance: { increment: coins },
      },
    });
    await this.prisma.coinTransaction.create({
      data: {
        userId,
        type,
        title,
        coinAmount: BigInt(coins),
        balanceAfter: u.walletBalance,
        status: 'success',
      },
    });
  }

  private async verifyGoogleIdToken(
    idToken: string,
  ): Promise<Record<string, unknown> | null> {
    const clientId = this.config.get<string>('GOOGLE_CLIENT_ID');
    const isProd = this.config.get('NODE_ENV') === 'production';
    if (!clientId) {
      if (isProd) {
        throw new UnauthorizedException({
          code: 'AUTH_CONFIG_ERROR',
          message: 'Google authentication is not configured in production',
        });
      }
      // Dev fallback: decode JWT payload without signature when GOOGLE_CLIENT_ID unset
      try {
        const parts = idToken.split('.');
        if (parts.length < 2) return null;
        const json = Buffer.from(parts[1], 'base64url').toString('utf8');
        return JSON.parse(json) as Record<string, unknown>;
      } catch {
        return null;
      }
    }

    try {
      const url = new URL('https://oauth2.googleapis.com/tokeninfo');
      url.searchParams.set('id_token', idToken);
      // 4xx (bad / expired token) is a normal answer; 5xx and network errors count against the breaker.
      const payload = await breakers.google.exec(async () => {
        const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
        if (res.status >= 500) throw Object.assign(new Error(`Google tokeninfo ${res.status}`), { status: res.status });
        if (!res.ok) return null;
        return (await res.json()) as Record<string, unknown>;
      });
      if (!payload || payload.aud !== clientId) return null;
      return payload;
    } catch (e) {
      if (isCircuitOpenError(e)) throw serviceBusy();
      if (isTimeoutError(e)) {
        throw new ServiceUnavailableException({
          success: false,
          error: { code: 'GOOGLE_TIMEOUT', message: 'Google sign-in is slow right now. Please try again.' },
        });
      }
      return null;
    }
  }
}
