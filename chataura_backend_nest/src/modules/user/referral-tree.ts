import { Prisma } from '@prisma/client';

/**
 * Referral cash card tree (docs/REFERRAL_CASH_CARD_MASTER_PLAN.md in the app repo).
 * `referral_links` holds who brought whom; `referral_ancestors` holds the up-to-10 people above
 * each user, so a payout finds its upline in one indexed query.
 */

/** Levels kept in the tree. Payouts use fewer (8 today); the rest is a backup for later. */
export const REFERRAL_TREE_DEPTH = 10;

/** Start date from admin settings. Missing or invalid = the tree records nothing. */
export function cashCardStartAt(extra: unknown): Date | null {
  const raw = (extra as Record<string, unknown> | null)?.cash_card_start_at;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

export type ReferralLinkResult = 'linked' | 'before_start' | 'exists' | 'loop';

/**
 * Adds invitee → parent to the tree. Call inside the transaction that pays the invite, so a link
 * exists only for an accepted referral. Only invitees whose account was made on or after
 * `cash_card_start_at` are linked: old accounts never join the tree.
 */
export async function addReferralLink(
  tx: Prisma.TransactionClient,
  inviteeId: bigint,
  parentId: bigint,
): Promise<ReferralLinkResult> {
  if (inviteeId === parentId) return 'loop';
  const [settings, invitee] = await Promise.all([
    tx.adminSetting.findUnique({ where: { id: 1 }, select: { extraSettings: true } }),
    tx.user.findUnique({ where: { id: inviteeId }, select: { createdAt: true } }),
  ]);
  const start = cashCardStartAt(settings?.extraSettings);
  if (!start || !invitee || invitee.createdAt < start) return 'before_start';

  // One lock for all tree writes: a link and a link below it made at the same moment must not
  // read each other half-written. Paid invites are rare, so this never queues for long.
  await tx.$queryRaw`SELECT 1 AS ok FROM (SELECT pg_advisory_xact_lock(hashtext('referral_tree'))) AS l`;

  // A code added after signup could point down the invitee's own tree (U invited V, then U adds V's code).
  const loop = await tx.referralAncestor.findFirst({
    where: { userId: parentId, ancestorId: inviteeId },
    select: { depth: true },
  });
  if (loop) return 'loop';

  const created = await tx.referralLink.createMany({
    data: [{ userId: inviteeId, parentId }],
    skipDuplicates: true,
  });
  if (created.count === 0) return 'exists';

  // The invitee's own upline: the parent, then the parent's upline one level further, capped.
  await tx.$executeRaw`
    INSERT INTO referral_ancestors (user_id, depth, ancestor_id)
    SELECT ${inviteeId}, 1, ${parentId}
    UNION ALL
    SELECT ${inviteeId}, depth + 1, ancestor_id
      FROM referral_ancestors
     WHERE user_id = ${parentId} AND depth < ${REFERRAL_TREE_DEPTH}
    ON CONFLICT DO NOTHING`;

  // The invitee may already have people below (they invited friends before adding a code):
  // each of them gains the invitee's new upline too.
  await tx.$executeRaw`
    INSERT INTO referral_ancestors (user_id, depth, ancestor_id)
    SELECT d.user_id, d.depth + a.depth, a.ancestor_id
      FROM referral_ancestors d
      JOIN referral_ancestors a ON a.user_id = ${inviteeId}
     WHERE d.ancestor_id = ${inviteeId} AND d.depth + a.depth <= ${REFERRAL_TREE_DEPTH}
    ON CONFLICT DO NOTHING`;

  return 'linked';
}

/** The people above a user, nearest first (depth 1 = direct inviter), up to `maxDepth`. */
export async function uplineOf(
  client: Pick<Prisma.TransactionClient, 'referralAncestor'>,
  userId: bigint,
  maxDepth: number,
): Promise<{ depth: number; ancestorId: bigint }[]> {
  return client.referralAncestor.findMany({
    where: { userId, depth: { lte: Math.min(maxDepth, REFERRAL_TREE_DEPTH) } },
    orderBy: { depth: 'asc' },
    select: { depth: true, ancestorId: true },
  });
}

/** How many people sit at each level below a user (levels 1..maxDepth). */
export async function teamCounts(
  client: Pick<Prisma.TransactionClient, 'referralAncestor'>,
  userId: bigint,
  maxDepth: number,
): Promise<Record<number, number>> {
  const rows = await client.referralAncestor.groupBy({
    by: ['depth'],
    where: { ancestorId: userId, depth: { lte: Math.min(maxDepth, REFERRAL_TREE_DEPTH) } },
    _count: { _all: true },
  });
  const out: Record<number, number> = {};
  for (let d = 1; d <= Math.min(maxDepth, REFERRAL_TREE_DEPTH); d++) out[d] = 0;
  for (const r of rows) out[r.depth] = r._count._all;
  return out;
}
