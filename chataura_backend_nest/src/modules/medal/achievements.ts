import { Prisma, PrismaClient } from '@prisma/client';
import { periodCreatedAtFilter, periodKey } from '../relationship/relationship-period';

type Db = Prisma.TransactionClient | PrismaClient;

/**
 * Achievement medals on a profile (one scroller): SVIP N..1 (art from `medals`), last week's top 3
 * gift sender / receiver, recharge level, user level. Except SVIP, the app draws the art and the number.
 */
export interface AchievementMedal {
  kind: 'svip' | 'rank_sender' | 'rank_receiver' | 'recharge' | 'level';
  level: number;
  image_url: string | null;
}

export function achievementList(a: {
  svipLevel: number;
  svipMedals: Array<{ svipLevel: number; imageUrl: string }>;
  senderRank: number | null;
  receiverRank: number | null;
  rechargeLevel: number;
  userLevel: number;
}): AchievementMedal[] {
  const out: AchievementMedal[] = [];
  for (let l = a.svipLevel; l >= 1; l--) {
    const m = a.svipMedals.find((x) => x.svipLevel === l);
    if (m) out.push({ kind: 'svip', level: l, image_url: m.imageUrl });
  }
  if (a.senderRank) out.push({ kind: 'rank_sender', level: a.senderRank, image_url: null });
  if (a.receiverRank) out.push({ kind: 'rank_receiver', level: a.receiverRank, image_url: null });
  if (a.rechargeLevel > 0) out.push({ kind: 'recharge', level: a.rechargeLevel, image_url: null });
  if (a.userLevel > 0) out.push({ kind: 'level', level: a.userLevel, image_url: null });
  return out;
}

// Last week's top 3 never changes during this week: one query per week per process.
let topCache: { week: string; top: Promise<{ sender: bigint[]; receiver: bigint[] }> } | null = null;

/** Top 3 of the last finished ISO week, same scores as the ranking screen (Charm / Honor). */
export function lastWeekTop3(db: Db, now = new Date()) {
  const prev = new Date(now.getTime() - 7 * 86_400_000);
  const week = periodKey('weekly', prev);
  if (topCache?.week === week) return topCache.top;
  const { gte, lt } = periodCreatedAtFilter('weekly', prev)!;
  const top3 = (filter: Prisma.Sql, score: Prisma.Sql) =>
    db.$queryRaw<Array<{ user_id: bigint }>>`
      SELECT user_id FROM coin_transactions
      WHERE ${filter} AND created_at >= ${gte} AND created_at < ${lt}
      GROUP BY user_id HAVING ${score} > 0
      ORDER BY ${score} DESC, user_id ASC LIMIT 3`.then((r) => r.map((x) => x.user_id));
  const top = Promise.all([
    top3(Prisma.sql`type IN ('GIFT', 'ROCKET') AND coin_amount < 0`, Prisma.sql`SUM(ABS(coin_amount))`),
    top3(
      Prisma.sql`type = 'GIFT_RECEIVED'`,
      Prisma.sql`SUM(COALESCE(net_amount, 0) + COALESCE(commission_amount, 0))`,
    ),
  ]).then(([sender, receiver]) => ({ sender, receiver }));
  topCache = { week, top };
  top.catch(() => (topCache = null)); // retry on the next profile view
  return top;
}

const rankOf = (ids: bigint[], userId: bigint) => {
  const i = ids.indexOf(userId);
  return i < 0 ? null : i + 1;
};

export async function achievementMedals(
  db: Db,
  userId: bigint,
  svipLevel: number,
  rechargeLevel: number,
  userLevel: number,
): Promise<AchievementMedal[]> {
  const [svipMedals, top] = await Promise.all([
    svipLevel > 0
      ? db.medal.findMany({
          where: { svipLevel: { gte: 1, lte: svipLevel }, isActive: true },
          select: { svipLevel: true, imageUrl: true },
        })
      : Promise.resolve([]),
    lastWeekTop3(db).catch(() => ({ sender: [] as bigint[], receiver: [] as bigint[] })),
  ]);
  return achievementList({
    svipLevel,
    svipMedals,
    senderRank: rankOf(top.sender, userId),
    receiverRank: rankOf(top.receiver, userId),
    rechargeLevel,
    userLevel,
  });
}
