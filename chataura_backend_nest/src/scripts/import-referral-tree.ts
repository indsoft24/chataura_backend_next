/**
 * One-off: brings every old accepted invite (users.invited_by) into the cash card referral tree.
 * Pays nothing: cash card payouts only count recharges after cash_card_start_at.
 *
 *   node dist/scripts/import-referral-tree.js            # dry run: counts only, rolls back
 *   node dist/scripts/import-referral-tree.js --apply    # writes
 */
import { PrismaClient } from '@prisma/client';
import { importOldReferrals } from '../modules/user/referral-tree';

class DryRun extends Error {}

async function main() {
  const apply = process.argv.includes('--apply');
  const prisma = new PrismaClient();
  try {
    const before = await prisma.referralLink.count();
    let result: Awaited<ReturnType<typeof importOldReferrals>> | undefined;
    try {
      await prisma.$transaction(
        async (tx) => {
          result = await importOldReferrals(tx);
          if (!apply) throw new DryRun();
        },
        { timeout: 600_000, maxWait: 30_000 },
      );
    } catch (e) {
      if (!(e instanceof DryRun)) throw e;
    }
    console.log(
      `${apply ? 'APPLIED' : 'DRY RUN (nothing written)'}: links before ${before}, ` +
        `links added ${result!.linksAdded}, upline rows ${result!.ancestorRows}`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
