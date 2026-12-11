jest.mock('@nestjs/config', () => ({ ConfigService: class {} }));
jest.mock('../../common/redis/redis.service', () => ({ RedisService: class {} }));

import { IntegrityService } from './integrity.service';

const make = (env: Record<string, string>) =>
  new IntegrityService({ get: (k: string, d?: string) => env[k] ?? d } as any, {} as any);

describe('IntegrityService allow-list', () => {
  const env = { PLAY_INTEGRITY_MODE: 'enforce', PLAY_INTEGRITY_ALLOW_EMAILS: 'a@x.com, B@y.com' };

  it('lets listed emails in without a token (any case)', async () => {
    await expect(make(env).check('login', undefined, undefined, null, null, 'b@Y.com')).resolves.toBeUndefined();
  });

  it('still blocks other emails without a token', async () => {
    await expect(make(env).check('login', undefined, undefined, null, null, 'c@x.com')).rejects.toThrow();
    await expect(make(env).check('login', undefined, undefined, null, null, null)).rejects.toThrow();
  });
});
