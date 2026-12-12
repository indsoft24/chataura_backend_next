import { PrismaClient } from '@prisma/client';
import { addReferralLink, importOldReferrals, teamCounts, uplineOf } from './referral-tree';

// Needs a migrated throwaway DB: REFERRAL_DB_TEST=1 DATABASE_URL=…/referral_tmp npx jest referral-tree.db
const run = process.env.REFERRAL_DB_TEST ? describe : describe.skip;

run('referral cash card tree (real DB)', () => {
  const prisma = new PrismaClient();
  const tag = Date.now().toString().slice(-6);
  let n = 0;
  const start = new Date(Date.now() - 60_000);

  const newUser = async (createdAt = new Date()) =>
    (await prisma.user.create({ data: { password: 'x', displayId: `rt${tag}_${n++}`, createdAt } })).id;
  const link = (invitee: bigint, parent: bigint) =>
    prisma.$transaction((tx) => addReferralLink(tx, invitee, parent));
  const ups = async (u: bigint) => (await uplineOf(prisma, u, 10)).map((r) => [r.depth, r.ancestorId]);

  beforeAll(async () => {
    await prisma.adminSetting.upsert({
      where: { id: 1 },
      create: { id: 1, extraSettings: { cash_card_start_at: start.toISOString() } },
      update: { extraSettings: { cash_card_start_at: start.toISOString() } },
    });
  });
  afterAll(() => prisma.$disconnect());

  it('a chain of 12 keeps only the nearest 10 above each user', async () => {
    const chain: bigint[] = [];
    for (let i = 0; i < 12; i++) chain.push(await newUser());
    for (let i = 1; i < 12; i++) expect(await link(chain[i], chain[i - 1])).toBe('linked');

    const last = chain[11];
    const up = await ups(last);
    expect(up).toHaveLength(10);
    expect(up[0]).toEqual([1, chain[10]]);
    expect(up[9]).toEqual([10, chain[1]]); // chain[0] is level 11: not kept
    expect(await uplineOf(prisma, last, 8)).toHaveLength(8);

    const team = await teamCounts(prisma, chain[0], 10);
    expect(team[1]).toBe(1);
    expect(team[10]).toBe(1);
  });

  it('a link is written once and never changes', async () => {
    const [a, b, c] = [await newUser(), await newUser(), await newUser()];
    expect(await link(c, a)).toBe('linked');
    expect(await link(c, b)).toBe('exists');
    expect(await ups(c)).toEqual([[1, a]]);
  });

  it('old accounts join too; the import brings old invites in with their full upline', async () => {
    const oldTop = await newUser(new Date(start.getTime() - 86_400_000));
    const oldMid = await newUser(new Date(start.getTime() - 3_600_000));
    const oldChild = await newUser(new Date(start.getTime() - 1_800_000));
    // Old invites: only users.invited_by, nothing in the tree yet.
    await prisma.user.update({ where: { id: oldMid }, data: { invitedBy: oldTop } });
    await prisma.user.update({ where: { id: oldChild }, data: { invitedBy: oldMid } });
    const fresh = await newUser();
    expect(await link(fresh, oldChild)).toBe('linked');
    expect(await ups(fresh)).toEqual([[1, oldChild]]);

    const r = await prisma.$transaction((tx) => importOldReferrals(tx));
    expect(r.linksAdded).toBeGreaterThanOrEqual(2);
    expect(await ups(fresh)).toEqual([[1, oldChild], [2, oldMid], [3, oldTop]]);
    expect(await ups(oldChild)).toEqual([[1, oldMid], [2, oldTop]]);

    // Running it again changes nothing.
    const again = await prisma.$transaction((tx) => importOldReferrals(tx));
    expect(again.linksAdded).toBe(0);
    expect(await ups(fresh)).toEqual([[1, oldChild], [2, oldMid], [3, oldTop]]);
  });

  it('a loop in old data never makes anyone their own upline', async () => {
    const [a, b] = [await newUser(), await newUser()];
    await prisma.user.update({ where: { id: a }, data: { invitedBy: b } });
    await prisma.user.update({ where: { id: b }, data: { invitedBy: a } });
    await prisma.$transaction((tx) => importOldReferrals(tx));
    expect(await ups(a)).toEqual([[1, b]]);
    expect(await ups(b)).toEqual([[1, a]]);
  });

  it('a code added later gives the whole team below the new upline, and loops are refused', async () => {
    const [top, u, v, w] = [await newUser(), await newUser(), await newUser(), await newUser()];
    expect(await link(v, u)).toBe('linked'); // u invited v before u had an inviter
    expect(await link(w, v)).toBe('linked');
    expect(await link(u, w)).toBe('loop'); // u adds w's code: w is below u
    expect(await link(u, top)).toBe('linked');
    expect(await ups(w)).toEqual([[1, v], [2, u], [3, top]]);
    expect(await link(top, top)).toBe('loop');
  });
});
