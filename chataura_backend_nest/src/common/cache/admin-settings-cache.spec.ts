jest.mock('@nestjs/schedule', () => ({ Cron: () => () => undefined }));
jest.mock('../fcm/realtime.service', () => ({ RealtimeService: class {} }));
jest.mock('../prisma/prisma.service', () => ({ PrismaService: class {} }));
import { ADMIN_SETTINGS_TTL_MS, cachedAdminSettings, clearAdminSettingsCache } from './admin-settings-cache';
import { MusicalChairService } from '../../modules/musical-chair/musical-chair.service';

function fakePrisma() {
  let extra: Record<string, unknown> = {};
  const calls = { read: 0 };
  return {
    calls,
    adminSetting: {
      findUnique: async () => (calls.read++, { id: 1, extraSettings: extra }),
      upsert: async (a: { update: { extraSettings: Record<string, unknown> } }) => (extra = a.update.extraSettings),
    },
    room: { findFirst: async () => ({ id: 'r1' }) },
    musicalChairSession: { findFirst: async () => null },
  };
}

describe('admin settings cache', () => {
  beforeEach(() => clearAdminSettingsCache());
  afterEach(() => jest.useRealTimers());

  it('reads the row once per ttl and again after a clear', async () => {
    const p = fakePrisma();
    await Promise.all([cachedAdminSettings(p as never), cachedAdminSettings(p as never)]);
    await cachedAdminSettings(p as never);
    expect(p.calls.read).toBe(1);
    clearAdminSettingsCache();
    await cachedAdminSettings(p as never);
    expect(p.calls.read).toBe(2);
  });

  it('expires after the ttl', async () => {
    jest.useFakeTimers({ now: 1_000_000 });
    const p = fakePrisma();
    await cachedAdminSettings(p as never);
    jest.setSystemTime(1_000_000 + ADMIN_SETTINGS_TTL_MS + 1);
    await cachedAdminSettings(p as never);
    expect(p.calls.read).toBe(2);
  });

  it('room polls share the cached flag, and an admin save shows at once', async () => {
    const p = fakePrisma();
    const svc = new MusicalChairService(p as never, {} as never);
    expect((await svc.state('r1')).enabled).toBe(false);
    await svc.state('r1');
    expect(p.calls.read).toBe(1);
    await svc.setEnabled(true, 1n);
    expect((await svc.state('r1')).enabled).toBe(true);
  });
});
