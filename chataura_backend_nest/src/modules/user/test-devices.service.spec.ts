jest.mock('@nestjs/config', () => ({ ConfigService: class {} }));
jest.mock('../../common/prisma/prisma.service', () => ({ PrismaService: class {} }));
import { TestDevicesService } from './test-devices.service';

function setup(secret = 's1') {
  const rows: any[] = [];
  const prisma: any = {
    testDevice: {
      findMany: jest.fn(async ({ where }: any) =>
        rows.filter((r) => r.deviceId === where.deviceId && r.drmId === where.drmId && !r.removedAt && r.expiresAt > new Date()),
      ),
      count: jest.fn(async () => rows.filter((r) => !r.removedAt).length),
      create: jest.fn(async ({ data }: any) => {
        const r = { id: BigInt(rows.length + 1), removedAt: null, ...data };
        rows.push(r);
        return r;
      }),
    },
    authDevice: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === 7n ? { id: 7n, userId: 5n, deviceId: 'dev-a', drmId: 'drm-a' } : where.id === 8n ? { id: 8n, userId: 5n, deviceId: 'dev-b', drmId: null } : null,
      ),
    },
  };
  const config: any = { get: (k: string, d?: string) => (k === 'JWT_SECRET' ? secret : d) };
  return { svc: new TestDevicesService(prisma, config), rows, prisma, config };
}

describe('TestDevicesService', () => {
  it('a phone added through the panel matches only with both ids', async () => {
    const { svc } = setup();
    await svc.add(1n, { auth_device_id: 7, label: 'QA phone', days: 30 });
    expect(await svc.isTestPhone('dev-a', 'drm-a')).toBe(true);
    expect(await svc.isTestPhone('dev-a', null)).toBe(false);
    expect(await svc.isTestPhone('dev-a', 'other')).toBe(false);
  });

  it('ignores a row written straight into the database (no valid signature)', async () => {
    const { svc, rows } = setup();
    rows.push({ id: 99n, deviceId: 'x', drmId: 'y', addedBy: 1n, label: 'hack', expiresAt: new Date(Date.now() + 1e9), signature: 'ab'.repeat(32), removedAt: null });
    expect(await svc.isTestPhone('x', 'y')).toBe(false);
  });

  it('a copied row with a changed expiry or phone fails the signature', async () => {
    const { svc, rows } = setup();
    await svc.add(1n, { auth_device_id: 7, label: 'QA', days: 30 });
    rows.push({ ...rows[0], id: 2n, deviceId: 'dev-z' });
    expect(await svc.isTestPhone('dev-z', 'drm-a')).toBe(false);
    rows[0].expiresAt = new Date(Date.now() + 999 * 86_400_000);
    expect(await svc.isTestPhone('dev-a', 'drm-a')).toBe(false);
  });

  it('a different server secret does not accept the rows', async () => {
    const a = setup('s1');
    await a.svc.add(1n, { auth_device_id: 7, label: 'QA', days: 30 });
    const b = setup('s2');
    b.rows.push(...a.rows);
    expect(await b.svc.isTestPhone('dev-a', 'drm-a')).toBe(false);
  });

  it('refuses a phone without the second id, bad days, or no name', async () => {
    const { svc } = setup();
    await expect(svc.add(1n, { auth_device_id: 8, label: 'x', days: 30 })).rejects.toThrow();
    await expect(svc.add(1n, { auth_device_id: 7, label: 'x', days: 365 })).rejects.toThrow();
    await expect(svc.add(1n, { auth_device_id: 7, label: ' ', days: 30 })).rejects.toThrow();
  });
});
