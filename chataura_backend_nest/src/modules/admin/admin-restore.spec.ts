jest.mock('../room/room-state/room-state.service', () => ({ RoomStateService: class {} }));
jest.mock('@nestjs/schedule', () => ({ Cron: () => () => undefined, Interval: () => () => undefined }));
jest.mock('../user/user.serializer', () => ({ userForApi: (u: unknown) => u }));
import { AdminService } from './admin.service';

const superadmin = { id: 1n, role: 'admin', staffBadgeType: 'superadmin' } as never;
const manager = { id: 2n, role: 'admin', staffBadgeType: 'manager' } as never;

function setup(user: Record<string, unknown>, others: Record<string, { id: bigint }> = {}) {
  const update = jest.fn(async (a: { data: Record<string, unknown> }) => a.data);
  const svc = Object.create(AdminService.prototype);
  svc.prisma = {
    user: {
      update,
      findUnique: async ({ where }: { where: { id?: bigint; email?: string; phone?: string } }) =>
        where.id ? { id: where.id, ...user } : (others[(where.email ?? where.phone)!] ?? null),
    },
  };
  return { svc: svc as AdminService, update };
}
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.getResponse().error.code);
const selfDeleted = { email: 'deleted_9@deleted.local', deletedEmail: 'a@b.com', deletedPhone: '99' };

describe('restoreUser', () => {
  it('gives a self-deleted account its email and phone back', async () => {
    const { svc, update } = setup(selfDeleted);
    await svc.restoreUser(manager, 9n);
    expect(update.mock.calls[0][0].data).toMatchObject({ email: 'a@b.com', phone: '99', deletedEmail: null, accountStatus: 'active', deletedAt: null });
  });
  it('leaves the phone out when another account uses it, refuses when the email is used', async () => {
    const a = setup(selfDeleted, { '99': { id: 5n } });
    await a.svc.restoreUser(manager, 9n);
    expect(a.update.mock.calls[0][0].data).not.toHaveProperty('phone');
    const b = setup(selfDeleted, { 'a@b.com': { id: 5n } });
    expect(await code(b.svc.restoreUser(superadmin, 9n))).toBe('EMAIL_IN_USE');
    expect(b.update).not.toHaveBeenCalled();
  });
  it('old deletions need an email, typed by the superadmin only', async () => {
    const old = { ...selfDeleted, deletedEmail: null, deletedPhone: null };
    expect(await code(setup(old).svc.restoreUser(superadmin, 9n))).toBe('EMAIL_NEEDED');
    expect(await code(setup(old).svc.restoreUser(manager, 9n, 'x@y.com'))).toBe('FORBIDDEN');
    expect(await code(setup(old).svc.restoreUser(superadmin, 9n, 'nope'))).toBe('INVALID_EMAIL');
    const ok = setup(old);
    await ok.svc.restoreUser(superadmin, 9n, ' X@Y.com ');
    expect(ok.update.mock.calls[0][0].data.email).toBe('x@y.com');
  });
  it('an admin-deactivated account keeps its own email', async () => {
    const { svc, update } = setup({ email: 'me@x.com' });
    await svc.restoreUser(manager, 9n, 'evil@x.com');
    expect(update.mock.calls[0][0].data).not.toHaveProperty('email');
  });
});
