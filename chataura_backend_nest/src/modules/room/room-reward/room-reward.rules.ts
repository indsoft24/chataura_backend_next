/**
 * Room Reward presence and partner rules (pure, unit tested).
 */

/** Heartbeats arrive every ~15 s; a member is "here" if one arrived within this window. */
export const MIN_LIVENESS_MS = 45_000;

/**
 * Start of a member's continuous stay after a join / heartbeat at [now]. A gap since the last
 * heartbeat shorter than [gapMs] (brief drop, rejoin, app switch) keeps the original start;
 * anything longer — or no previous stay — starts a new one.
 */
export function nextStayStart(
  prev: { stayStartedAt: Date | null; lastHeartbeatAt: Date | null } | null,
  now: Date,
  gapMs: number,
): Date {
  if (!prev?.stayStartedAt || !prev.lastHeartbeatAt) return now;
  const gap = now.getTime() - prev.lastHeartbeatAt.getTime();
  return gap <= Math.max(gapMs, MIN_LIVENESS_MS) ? prev.stayStartedAt : now;
}

export type MemberPresence = {
  userId: bigint;
  isActive: boolean;
  stayStartedAt: Date | null;
  lastHeartbeatAt: Date | null;
};

/**
 * Qualified visitor: in the room now (active, recent heartbeat), continuously for at least
 * [presenceMs], and not the room owner. Seating is not required.
 */
export function isQualifiedVisitor(
  m: MemberPresence,
  ownerId: bigint,
  now: Date,
  presenceMs: number,
  gapMs: number,
): boolean {
  if (!m.isActive || m.userId === ownerId) return false;
  if (!m.stayStartedAt || !m.lastHeartbeatAt) return false;
  const live = now.getTime() - m.lastHeartbeatAt.getTime() <= Math.max(gapMs, MIN_LIVENESS_MS);
  return live && now.getTime() - m.stayStartedAt.getTime() >= presenceMs;
}

export type PartnerCandidate = {
  userId: bigint;
  /** Coins gifted in this room toward the level being paid. */
  giftedCoins: bigint;
  stayStartedAt: Date;
};

export type RankedPartner = PartnerCandidate & { rank: number; staySeconds: number };

/**
 * Partners for a level, at most [slots], all of them qualified visitors:
 *   1. the first half of the slots (rounded up): top gifters toward this level
 *   2. the other half: visitors who gifted nothing, longest stay first
 *   3. slots still empty: the remaining gifters
 * Ties go to the longer stay, then the account id, so a re-run picks the same people.
 */
export function rankPartners(
  candidates: PartnerCandidate[],
  slots: number,
  now: Date,
): RankedPartner[] {
  if (slots <= 0) return [];
  const ranked = [...candidates].sort((a, b) => {
    if (a.giftedCoins !== b.giftedCoins) return a.giftedCoins > b.giftedCoins ? -1 : 1;
    const sa = a.stayStartedAt.getTime();
    const sb = b.stayStartedAt.getTime();
    if (sa !== sb) return sa - sb;
    return a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0;
  });
  const gifters = ranked.filter((c) => c.giftedCoins > 0n);
  const half = Math.ceil(slots / 2);
  return [...gifters.slice(0, half), ...ranked.filter((c) => c.giftedCoins <= 0n), ...gifters.slice(half)]
    .slice(0, slots)
    .map((c, i) => ({
      ...c,
      rank: i + 1,
      staySeconds: Math.max(0, Math.floor((now.getTime() - c.stayStartedAt.getTime()) / 1000)),
    }));
}

/** Gifts that count toward room levels: not CP/BCP, not sent by the room owner. */
export function giftCountsForRoomReward(
  category: string | null | undefined,
  senderId: bigint,
  ownerId: bigint,
): boolean {
  const c = (category ?? '').toLowerCase();
  if (c === 'cp' || c === 'bcp') return false;
  return senderId !== ownerId;
}

/** The reward week runs Monday 00:00 to the next Monday 00:00, India time (UTC+5:30, no daylight saving). */
const IST_OFFSET_MS = 330 * 60_000;
const WEEK_MS = 7 * 86_400_000;

/** Start of the reward week containing [now], as a UTC instant. */
export function rewardWeekStart(now: Date): Date {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const sinceMonday = (ist.getUTCDay() + 6) % 7; // Monday = 0
  const mondayIst = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() - sinceMonday);
  return new Date(mondayIst - IST_OFFSET_MS);
}

/** Week label stored on progress and payouts: the Monday's date in India, e.g. "2026-12-07". */
export function rewardPeriodKey(now: Date): string {
  return new Date(rewardWeekStart(now).getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** When the current reward week ends (the next progress reset). */
export function rewardResetAt(now: Date): Date {
  return new Date(rewardWeekStart(now).getTime() + WEEK_MS);
}
