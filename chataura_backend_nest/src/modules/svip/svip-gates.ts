import { ForbiddenException } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { svipFullLevelOf, svipLevelOf } from './svip-chrome';
import { SVIP_EXTRAS_LEVEL, extrasActive } from './svip-extras.rules';

/** Lowest SVIP level that unlocks the functional privileges (pictures, visitors, profile background). */
export const SVIP_PRIVILEGE_LEVEL = 1;

/** Lowest SVIP level with hidden profile visits. */
export const SVIP_STEALTH_LEVEL = 2;

/** Lowest SVIP level that hosts cannot kick. Parked at 7 (was 3): see docs/PARKED_SVIP_FEATURES.md. */
export const SVIP_KICK_PROTECT_LEVEL = 7;

/** Lowest SVIP level that earns extra XP, and the extra share (+20%). */
export const SVIP_XP_BOOST_LEVEL = 2;
export const SVIP_XP_BOOST_PCT = 20;

/** `xp` plus the SVIP bonus for a member at `level` (whole XP, rounded down). */
export function boostXp(xp: number, level: number): number {
  if (xp <= 0 || level < SVIP_XP_BOOST_LEVEL) return xp;
  return Math.floor((xp * (100 + SVIP_XP_BOOST_PCT)) / 100);
}

/** XP a member really earns: every XP source goes through this so SVIP 2+ gets +20% everywhere. */
export async function svipBoostedXp(tx: Tx, userId: bigint, xp: number): Promise<number> {
  if (xp <= 0) return xp;
  return boostXp(xp, await svipLevelFor(tx, userId));
}

type Tx = Prisma.TransactionClient | PrismaClient;

export async function svipLevelFor(tx: Tx, userId: bigint): Promise<number> {
  return svipFullLevelOf(await tx.userSvip.findUnique({ where: { userId } }));
}

/**
 * 403 SVIP_REQUIRED unless the user holds at least `required`. Server-side gate for every privilege.
 * `graceOk`: the level still counts in grace (SVIP gifts), like the title / frame / entrance.
 */
export async function assertSvipLevel(
  tx: Tx,
  userId: bigint,
  required: number,
  what: string,
  graceOk = false,
) {
  if (required <= 0) return;
  const m = await tx.userSvip.findUnique({ where: { userId } });
  if ((graceOk ? svipLevelOf(m) : svipFullLevelOf(m)) >= required) return;
  throw new ForbiddenException({
    success: false,
    error: {
      code: 'SVIP_REQUIRED',
      message: `SVIP ${required} or higher is required to ${what}`,
      required_level: required,
    },
  });
}

/** 403 SVIP_KICK_PROTECTED when the member holds SVIP_KICK_PROTECT_LEVEL or higher (hosts cannot kick them). */
export async function assertKickable(tx: Tx, userId: bigint) {
  if ((await svipLevelFor(tx, userId)) < SVIP_KICK_PROTECT_LEVEL) return;
  throw new ForbiddenException({
    success: false,
    error: { code: 'SVIP_KICK_PROTECTED', message: 'This member has SVIP kick protection' },
  });
}

/**
 * A member's own (SVIP 3) room theme may be used only in a room that member owns, only after an admin approved it,
 * and only while the member still holds SVIP 3+. Normal admin themes (no owner) are always allowed.
 */
export async function assertThemeUsable(tx: Tx, roomOwnerId: bigint, themeId: bigint) {
  const t = await tx.roomTheme.findUnique({ where: { id: themeId }, select: { ownerUserId: true, status: true } });
  if (!t || t.ownerUserId == null) return;
  if (t.ownerUserId !== roomOwnerId || t.status !== 'approved') {
    throw new ForbiddenException({ success: false, error: { code: 'THEME_NOT_YOURS', message: 'This theme cannot be used here' } });
  }
  const svip = await tx.userSvip.findUnique({ where: { userId: roomOwnerId }, select: { level: true, status: true } });
  if (!extrasActive(svip)) {
    throw new ForbiddenException({
      success: false,
      error: { code: 'SVIP_REQUIRED', message: 'Your custom themes work while you have SVIP 3', required_level: SVIP_EXTRAS_LEVEL },
    });
  }
}
