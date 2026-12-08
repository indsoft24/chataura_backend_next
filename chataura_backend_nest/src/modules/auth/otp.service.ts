import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomInt } from 'crypto';
import * as nodemailer from 'nodemailer';
import { breakers, isSmtpFailure } from '../../common/resilience/breakers';
import { isCircuitOpenError, serviceBusy } from '../../common/resilience/circuit-breaker';
import { RedisService } from '../../common/redis/redis.service';

@Injectable()
export class OtpService {
  private readonly logger = new Logger(OtpService.name);

  constructor(
    private readonly redis: RedisService,
    private readonly config: ConfigService,
  ) {}

  generateOtp(): string {
    return String(randomInt(0, 1_000_000)).padStart(6, '0');
  }

  async store(key: string, otp: string, ttlSeconds: number): Promise<void> {
    const client = this.redis.getClient();
    await client.set(key, otp, 'EX', ttlSeconds);
  }

  async verify(key: string, otp: string): Promise<boolean> {
    const client = this.redis.getClient();
    const stored = await client.get(key);
    if (!stored || stored !== otp) return false;
    await client.del(key);
    return true;
  }

  async get(key: string): Promise<string | null> {
    const client = this.redis.getClient();
    return client.get(key);
  }

  async del(key: string): Promise<void> {
    const client = this.redis.getClient();
    await client.del(key);
  }

  async incrRate(key: string, ttlSeconds: number): Promise<number> {
    const client = this.redis.getClient();
    const n = await client.incr(key);
    if (n === 1) await client.expire(key, ttlSeconds);
    return n;
  }

  async sendEmail(
    to: string | string[],
    otp: string,
  ): Promise<{ sent: boolean; devOtp?: string }> {
    const host = this.config.get<string>('SMTP_HOST');
    const isProd = this.config.get('NODE_ENV') === 'production';
    if (!host) {
      if (isProd) {
        this.logger.error(
          `SMTP_HOST is not configured in production. Cannot send OTP to ${to}`,
        );
        throw new Error('Email delivery service is unconfigured in production');
      }
      this.logger.warn(`SMTP unset — OTP for ${to}: ${otp}`);
      return { sent: true, devOtp: otp };
    }

    const transporter = this.transporter(host);

    await this.viaBreaker(() =>
      transporter.sendMail({
        from: this.config.get('SMTP_FROM', 'noreply@chataura.local'),
        to: Array.isArray(to) ? to.join(', ') : to,
        subject: 'Your ChatAura verification code',
        text: `Your verification code is ${otp}. It expires in 15 minutes.`,
      }),
    );
    return { sent: true };
  }

  /** Admin-panel sign-in code, sent to every address in `to` at once. Throws when it cannot be sent. */
  async sendPanelCode(to: string[], code: string, minutes: number, who: string): Promise<void> {
    const host = this.config.get<string>('SMTP_HOST');
    if (!host) {
      if (this.config.get('NODE_ENV') === 'production') {
        this.logger.error('SMTP_HOST is not configured: panel sign-in code not sent');
        throw new Error('Email delivery service is unconfigured in production');
      }
      this.logger.warn(`SMTP unset — panel code for ${to.join(', ')}: ${code}`);
      return;
    }
    await this.viaBreaker(() =>
      this.transporter(host).sendMail({
        from: this.config.get('SMTP_FROM', 'noreply@chataura.local'),
        to: to.join(', '),
        subject: 'ChatAura admin sign-in code',
        text:
          `Sign-in code for ${who}: ${code}\n\nIt expires in ${minutes} minutes and works once.\n` +
          'If this was not you, do not share the code and change the password.',
      }),
    );
  }

  /**
   * SMTP through the shared breaker: while it is open the caller gets 503 SERVICE_BUSY at once.
   * A mail-server failure (timeout, 4xx/5xx not about the address) is tried once more right away.
   */
  private async viaBreaker<T>(send: () => Promise<T>): Promise<T> {
    try {
      try {
        return await breakers.smtp.exec(send);
      } catch (e) {
        if (isCircuitOpenError(e) || !isSmtpFailure(e)) throw e;
        this.logger.warn(`SMTP send failed, trying once more: ${String((e as Error)?.message ?? e)}`);
        return await breakers.smtp.exec(send);
      }
    } catch (e) {
      if (isCircuitOpenError(e)) throw serviceBusy();
      throw e;
    }
  }

  private transporter(host: string) {
    return nodemailer.createTransport({
      host,
      port: Number(this.config.get('SMTP_PORT', '587')),
      secure: false,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
      auth: {
        user: this.config.get('SMTP_USER'),
        pass: this.config.get('SMTP_PASS'),
      },
    });
  }
}
