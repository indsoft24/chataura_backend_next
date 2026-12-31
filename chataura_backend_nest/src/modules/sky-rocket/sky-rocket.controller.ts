import { Body, Controller, Get, Post, Put } from '@nestjs/common';
import { Throttle, seconds } from '@nestjs/throttler';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { AuthUser } from '../../common/decorators/current-user.decorator';
import { MinTier } from '../../common/decorators/min-tier.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { SkyRocketService } from './sky-rocket.service';

@Controller('games/sky-rocket')
export class SkyRocketController {
  constructor(private readonly sr: SkyRocketService) {}

  // The phone polls about twice a second while the rocket flies.
  @Throttle({ default: { limit: 240, ttl: seconds(60) } })
  @Get()
  state(@CurrentUser() user: AuthUser) {
    return this.sr.state(user.id);
  }

  @Throttle({ default: { limit: 120, ttl: seconds(60) } })
  @Post('bet')
  bet(@CurrentUser() user: AuthUser, @Body() body: { amount?: unknown; request_id?: unknown }) {
    return this.sr.bet(user.id, body?.amount, body?.request_id);
  }

  @Throttle({ default: { limit: 120, ttl: seconds(60) } })
  @Post('cashout')
  cashout(@CurrentUser() user: AuthUser) {
    return this.sr.cashout(user.id);
  }
}

@Roles('admin')
@Controller('admin/sky-rocket')
export class SkyRocketAdminController {
  constructor(private readonly sr: SkyRocketService) {}

  @MinTier('superadmin')
  @Get()
  get() {
    return this.sr.adminView();
  }

  @MinTier('superadmin')
  @Get('stats')
  stats() {
    return this.sr.adminStats();
  }

  @MinTier('superadmin')
  @Put()
  set(@CurrentUser() user: AuthUser, @Body() body: Record<string, unknown>) {
    return this.sr.updateSettings(body ?? {}, user.id);
  }
}
