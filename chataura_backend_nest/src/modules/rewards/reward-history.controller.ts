import { BadRequestException, Controller, Get, NotFoundException, Param, Query } from '@nestjs/common';
import { Throttle, seconds } from '@nestjs/throttler';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { AuthUser } from '../../common/decorators/current-user.decorator';
import { MinTier } from '../../common/decorators/min-tier.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { PrismaService } from '../../common/prisma/prisma.service';
import { isRewardCategory, parseTzOffset } from './reward-history.rules';
import { RewardHistoryService } from './reward-history.service';

@Controller()
export class RewardHistoryController {
  constructor(private readonly rewards: RewardHistoryService) {}

  /** The signed-in user's rewards, newest first (cursor paged; summary on the first page). */
  @Throttle({ default: { limit: 60, ttl: seconds(60) } })
  @Get('users/me/rewards')
  history(
    @CurrentUser() user: AuthUser,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('category') category?: string,
    @Query('tz_offset') tzOffset?: string,
    @Query('fresh') fresh?: string,
    @Query('v') v?: string,
  ) {
    return this.rewards.history(user.id, {
      cursor,
      limit: limit ? Number(limit) : undefined,
      category: isRewardCategory(category) ? category : null,
      tzOffsetMinutes: parseTzOffset(tzOffset),
      fresh: fresh === '1' || fresh === 'true',
      v2: Number(v) >= 2,
    });
  }
}

/** IST, so admin day / month totals match the rest of the panel. */
const ADMIN_TZ_OFFSET_MINUTES = 330;

@Roles('admin')
@Controller('admin/users')
export class RewardHistoryAdminController {
  constructor(
    private readonly rewards: RewardHistoryService,
    private readonly prisma: PrismaService,
  ) {}

  /** One user's earnings, one row per credit (never grouped), newest first; cursor paged. */
  @MinTier('ceo')
  @Get(':id/earnings')
  async earnings(
    @Param('id') id: string,
    @Query('cursor') cursor?: string,
    @Query('category') category?: string,
  ) {
    if (!/^\d{1,19}$/.test(id)) throw new BadRequestException('Invalid user id');
    const userId = BigInt(id);
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, displayId: true, displayName: true, email: true, avatarUrl: true, walletBalance: true, gems: true },
    });
    if (!user) throw new NotFoundException('User not found');
    const page = await this.rewards.history(userId, {
      cursor,
      limit: 50,
      category: isRewardCategory(category) ? category : null,
      tzOffsetMinutes: ADMIN_TZ_OFFSET_MINUTES,
      fresh: !cursor,
      v2: true,
    });
    return {
      user: {
        id: Number(user.id),
        display_id: user.displayId,
        name: user.displayName,
        email: user.email,
        avatar_url: user.avatarUrl,
        coin_balance: Number(user.walletBalance),
        gems: Number(user.gems),
      },
      ...page,
    };
  }
}
