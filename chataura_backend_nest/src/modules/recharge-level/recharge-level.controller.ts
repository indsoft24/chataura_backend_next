import { Body, Controller, Get, Put } from '@nestjs/common';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { AuthUser } from '../../common/decorators/current-user.decorator';
import { MinTier } from '../../common/decorators/min-tier.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RechargeLevelService } from './recharge-level.service';

@Controller('recharge-levels')
export class RechargeLevelController {
  constructor(private readonly levels: RechargeLevelService) {}

  @Get()
  mine(@CurrentUser() user: AuthUser) {
    return this.levels.mine(user.id);
  }
}

@Roles('admin')
@Controller('admin/recharge-levels')
export class RechargeLevelAdminController {
  constructor(private readonly levels: RechargeLevelService) {}

  @MinTier('superadmin')
  @Get()
  get() {
    return this.levels.adminGet();
  }

  @MinTier('superadmin')
  @Put()
  update(
    @CurrentUser() user: AuthUser,
    @Body() body: { enabled?: unknown; seller_coins_per_inr?: unknown; levels?: unknown },
  ) {
    return this.levels.adminUpdate(body, user.id);
  }
}
