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

export type ReferralLinkResult = 'linked' | 'exists' | 'loop';

/**
 * Adds invitee → parent to the tree. Call inside the transaction that pays the invite, so a link
 * exists only for an accepted referral. Every accepted invite joins (old ones came in through
 * `importOldReferrals`); `cash_card_start_at` only decides which recharges pay.
 */
export async function addReferralLink(
  tx: Prisma.TransactionClient,
  inviteeId: bigint,
  parentId: bigint,
): Promise<ReferralLinkResult> {
  if (inviteeId === parentId) return 'loop';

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

/**
 * One-off: every old accepted invite (`users.invited_by`) joins the tree, then all upline rows are
 * rebuilt from `referral_links`. Safe to run again: links already there stay as they are.
 * Pays nothing by itself: payouts only look at recharges after `cash_card_start_at`.
 */
export async function importOldReferrals(
  tx: Prisma.TransactionClient,
): Promise<{ linksAdded: number; ancestorRows: number }> {
  await tx.$queryRaw`SELECT 1 AS ok FROM (SELECT pg_advisory_xact_lock(hashtext('referral_tree'))) AS l`;

  const linksAdded = await tx.$executeRaw`
    INSERT INTO referral_links (user_id, parent_id)
    SELECT u.id, u.invited_by
      FROM users u
      JOIN users p ON p.id = u.invited_by
     WHERE u.invited_by <> u.id
    ON CONFLICT (user_id) DO NOTHING`;

  await tx.$executeRaw`DELETE FROM referral_ancestors`;
  // Walk up at most 10 links; the path stops a loop in old data (A invited B, B invited A).
  const ancestorRows = await tx.$executeRaw`
    INSERT INTO referral_ancestors (user_id, depth, ancestor_id)
    WITH RECURSIVE up (user_id, depth, ancestor_id, path) AS (
      SELECT user_id, 1, parent_id, ARRAY[user_id, parent_id] FROM referral_links
      UNION ALL
      SELECT up.user_id, up.depth + 1, l.parent_id, up.path || l.parent_id
        FROM up
        JOIN referral_links l ON l.user_id = up.ancestor_id
       WHERE up.depth < ${REFERRAL_TREE_DEPTH} AND l.parent_id <> ALL (up.path)
    )
    SELECT user_id, depth, ancestor_id FROM up`;

  return { linksAdded, ancestorRows };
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
