const sendMail = jest.fn();
jest.mock('nodemailer', () => ({ createTransport: () => ({ sendMail }) }));
jest.mock('@nestjs/config', () => ({ ConfigService: class {} }));

import { breakers } from '../../common/resilience/breakers';
import { CircuitOpenError } from '../../common/resilience/circuit-breaker';
import { OtpService } from './otp.service';

const config: any = { get: (k: string, d?: string) => (k === 'SMTP_HOST' ? 'smtp.test' : d) };
const svc = new OtpService({} as any, config);

describe('OtpService mail retry', () => {
  beforeEach(() => sendMail.mockReset());
  afterEach(() => jest.restoreAllMocks());

  it('SMTP server failure: tried once more inline, then succeeds', async () => {
    sendMail.mockRejectedValueOnce(Object.assign(new Error('down'), { responseCode: 421 })).mockResolvedValueOnce({});
    await expect(svc.sendEmail('a@b.c', '123456')).resolves.toEqual({ sent: true });
    expect(sendMail).toHaveBeenCalledTimes(2);
  });

  it('bad address (550): no retry', async () => {
    sendMail.mockRejectedValue(Object.assign(new Error('no such user'), { responseCode: 550 }));
    await expect(svc.sendEmail('a@b.c', '123456')).rejects.toThrow('no such user');
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('breaker open: no retry, 503 SERVICE_BUSY', async () => {
    jest.spyOn(breakers.smtp, 'exec').mockRejectedValue(new CircuitOpenError('smtp'));
    await expect(svc.sendEmail('a@b.c', '123456')).rejects.toMatchObject({ status: 503 });
    expect(breakers.smtp.exec).toHaveBeenCalledTimes(1);
  });
});
