jest.mock('@nestjs/schedule', () => ({ Cron: () => () => undefined }));
jest.mock('@nestjs/config', () => ({ ConfigService: class {} }));
jest.mock('../../common/prisma/prisma.service', () => ({ PrismaService: class {} }));
import { PrismaClient } from '@prisma/client';
import { SvipExtrasService } from './svip-extras.service';

// Needs a migrated throwaway DB: SVIP_DB_TEST=1 DATABASE_URL=…/svip3_tmp npx jest svip-extras.db
const run = process.env.SVIP_DB_TEST ? describe : describe.skip;

run('SVIP 3 extras (real DB)', () => {
  const prisma = new PrismaClient();
  const svc = new SvipExtrasService(prisma as never, { get: () => 'http://localhost:3000' } as never);
  const tag = Date.now().toString().slice(-6);
  const ids: bigint[] = [];
  const base = 70_000_000 + Number(tag);

  const member = async (n: number, level = 3, status = 'active') => {
    const u = await prisma.user.create({ data: { password: 'x', displayId: String(7_000_000 + Number(tag) + n) } });
    ids.push(u.id);
    await prisma.userSvip.create({
      data: { userId: u.id, level, status, periodStartsAt: new Date(), periodEndsAt: new Date(Date.now() + 20 * 864e5) },
    });
    return u;
  };

  afterAll(async () => {
    await prisma.roomTheme.deleteMany({ where: { ownerUserId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
  });

  it('own ID: set once, unique, shown as display_id, original kept', async () => {
    const a = await member(1);
    const b = await member(2);
    const id = String(base);
    expect((await svc.checkVipId(a.id, id)).available).toBe(true);
    await svc.setVipId(a.id, id);
    const ua = await prisma.user.findUnique({ where: { id: a.id } });
    expect(ua?.displayId).toBe(id);
    expect(ua?.originalDisplayId).toBe(a.displayId);
    expect((await prisma.userSvip.findUnique({ where: { userId: a.id } }))?.vipId).toBe(id);
    // taken for others, not changeable for the owner
    expect((await svc.checkVipId(b.id, id)).available).toBe(false);
    await expect(svc.setVipId(b.id, id)).rejects.toMatchObject({ status: 409 });
    await expect(svc.setVipId(a.id, String(base + 1))).rejects.toMatchObject({ status: 409 });
  });

  it('two members racing for the same ID: exactly one wins', async () => {
    const a = await member(3);
    const b = await member(4);
    const id = String(base + 10);
    const r = await Promise.allSettled([svc.setVipId(a.id, id), svc.setVipId(b.id, id)]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(await prisma.user.count({ where: { displayId: id } })).toBe(1);
  });

  it('needs SVIP 3: a level 2 member is refused', async () => {
    const c = await member(5, 2);
    await expect(svc.setVipId(c.id, String(base + 20))).rejects.toMatchObject({ status: 403 });
  });

  it('clean-up gives the 7-digit ID back and frees the own ID', async () => {
    const a = await member(6);
    const id = String(base + 30);
    await svc.setVipId(a.id, id);
    await prisma.userSvip.update({ where: { userId: a.id }, data: { status: 'expired', motionAvatarUrl: 'http://localhost:3000/uploads/none.webp' } });
    expect(await svc.cleanupOwnIds()).toBeGreaterThanOrEqual(1);
    await svc.cleanupMotion();
    const ua = await prisma.user.findUnique({ where: { id: a.id } });
    expect(ua?.displayId).toBe(a.displayId);
    expect(ua?.originalDisplayId).toBeNull();
    expect((await prisma.userSvip.findUnique({ where: { userId: a.id } }))?.motionAvatarUrl).toBeNull();
    expect(await prisma.user.count({ where: { displayId: id } })).toBe(0); // free for anyone again
  });

  it('themes: the database refuses a 3rd; a rejected one frees its slot; a removed one keeps it', async () => {
    const a = await member(7);
    const mk = (slot: number, status = 'pending') =>
      prisma.roomTheme.create({ data: { name: `t${slot}`, imageUrl: 'x', isActive: false, ownerUserId: a.id, status, slot } });
    const t1 = await mk(1);
    await mk(2);
    await expect(mk(1)).rejects.toThrow(); // slot 1 already used
    await expect(prisma.roomTheme.create({ data: { name: 'x', ownerUserId: a.id, status: 'pending', slot: 3 } })).rejects.toThrow(); // only slots 1 and 2 exist
    await svc.adminRejectTheme(1n, t1.id, 'not ok');
    const again = await mk(1); // freed
    await svc.adminApproveTheme(1n, again.id);
    await svc.adminRemoveTheme(1n, again.id);
    await expect(mk(1)).rejects.toThrow(); // removed keeps the slot
  });
});
