jest.mock('../../common/prisma/prisma.service', () => ({ PrismaService: class {} }));
import { PrismaClient } from '@prisma/client';
import { AdminPrivateFramesService } from './admin-private-frames.service';

// Needs a migrated throwaway DB: SVIP_DB_TEST=1 DATABASE_URL=…/pf_tmp npx jest private-frames.db
const run = process.env.SVIP_DB_TEST ? describe : describe.skip;

run('private frames (real DB)', () => {
  const prisma = new PrismaClient();
  const svc = new AdminPrivateFramesService(prisma as never);
  const tag = Date.now().toString().slice(-6);
  let frameId = 0n; let u1 = 0n; let u2 = 0n;

  beforeAll(async () => {
    frameId = (await prisma.frame.create({ data: { name: `PF ${tag}`, slug: `pf_${tag}`, category: 'private', isActive: true } })).id;
    u1 = (await prisma.user.create({ data: { password: 'x', displayId: `91${tag}` } })).id;
    u2 = (await prisma.user.create({ data: { password: 'x', displayId: `92${tag}` } })).id;
  });
  afterAll(async () => {
    await prisma.frame.delete({ where: { id: frameId } });
    await prisma.user.deleteMany({ where: { id: { in: [u1, u2] } } });
    await prisma.$disconnect();
  });

  it('finds a member by the public ID', async () => {
    const r = await svc.findUser(`91${tag}`);
    expect(r.users[0].id).toBe(u1.toString());
  });

  it('no days = never ends; days = end date; giving again replaces it', async () => {
    const a = await svc.grant(1n, frameId, u1, undefined);
    expect(a.expires_at).toBeNull();
    const b = await svc.grant(1n, frameId, u1, 10);
    const left = (b.expires_at as Date).getTime() - Date.now();
    expect(left).toBeGreaterThan(9.9 * 864e5); expect(left).toBeLessThan(10.1 * 864e5);
    expect((await svc.holders(frameId)).holders).toHaveLength(1);
  });

  it('only a private frame can be given', async () => {
    const other = await prisma.frame.create({ data: { name: `x${tag}`, slug: `x_${tag}`, category: 'avatar' } });
    await expect(svc.grant(1n, other.id, u1, undefined)).rejects.toMatchObject({ status: 404 });
    await prisma.frame.delete({ where: { id: other.id } });
  });

  it('take back removes it and takes it off if worn', async () => {
    await svc.grant(1n, frameId, u2, undefined);
    await prisma.user.update({ where: { id: u2 }, data: { selectedFrameId: frameId } });
    await svc.revoke(frameId, u2);
    expect((await prisma.user.findUnique({ where: { id: u2 } }))?.selectedFrameId).toBeNull();
    expect((await svc.holders(frameId)).holders.map((h) => h.user_id)).toEqual([u1.toString()]);
  });
});
