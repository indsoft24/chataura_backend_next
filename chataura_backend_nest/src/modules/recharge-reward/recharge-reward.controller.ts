import { Body, Controller, Get, Put } from '@nestjs/common';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { AuthUser } from '../../common/decorators/current-user.decorator';
import { MinTier } from '../../common/decorators/min-tier.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RechargeRewardService } from './recharge-reward.service';

@Controller('recharge-rewards')
export class RechargeRewardController {
  constructor(private readonly rewards: RechargeRewardService) {}

  @Get()
  offers(@CurrentUser() user: AuthUser) {
    return this.rewards.offers(user.id);
  }
}

@Roles('admin')
@Controller('admin/recharge-rewards')
export class RechargeRewardAdminController {
  constructor(private readonly rewards: RechargeRewardService) {}

  @MinTier('superadmin')
  @Get()
  get() {
    return this.rewards.adminGet();
  }

  @MinTier('superadmin')
  @Put()
  update(@CurrentUser() user: AuthUser, @Body() body: { settings?: Record<string, unknown> }) {
    return this.rewards.adminUpdate(body, user.id);
  }
}
