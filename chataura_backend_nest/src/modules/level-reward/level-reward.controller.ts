import { Body, Controller, Get, Put } from '@nestjs/common';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { AuthUser } from '../../common/decorators/current-user.decorator';
import { MinTier } from '../../common/decorators/min-tier.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { LevelRewardService } from './level-reward.service';

@Controller('level-rewards')
export class LevelRewardController {
  constructor(private readonly rewards: LevelRewardService) {}

  @Get()
  mine(@CurrentUser() user: AuthUser) {
    return this.rewards.mine(user.id);
  }
}

@Roles('admin')
@Controller('admin/level-rewards')
export class LevelRewardAdminController {
  constructor(private readonly rewards: LevelRewardService) {}

  @MinTier('superadmin')
  @Get()
  get() {
    return this.rewards.adminGet();
  }

  @MinTier('superadmin')
  @Put()
  update(@CurrentUser() user: AuthUser, @Body() body: { enabled?: unknown; backfill?: unknown; rows?: unknown }) {
    return this.rewards.adminUpdate(body, user.id);
  }
}
