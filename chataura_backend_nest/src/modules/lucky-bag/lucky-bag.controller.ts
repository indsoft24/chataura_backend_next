import { Body, Controller, Get, Param, Post, Put } from '@nestjs/common';
import { Throttle, seconds } from '@nestjs/throttler';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { AuthUser } from '../../common/decorators/current-user.decorator';
import { MinTier } from '../../common/decorators/min-tier.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { LuckyBagService } from './lucky-bag.service';

@Controller('rooms/:id/lucky-bag')
export class LuckyBagController {
  constructor(private readonly bags: LuckyBagService) {}

  @Get()
  state(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.bags.state(user.id, id);
  }

  @Throttle({ default: { limit: 10, ttl: seconds(60) } })
  @Post()
  create(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: { coins?: unknown; slots?: unknown; minutes?: unknown },
  ) {
    return this.bags.create(user.id, id, body ?? {});
  }

  @Throttle({ default: { limit: 20, ttl: seconds(60) } })
  @Post('add')
  add(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: { coins?: unknown; slots?: unknown; minutes?: unknown },
  ) {
    return this.bags.add(user.id, id, body ?? {});
  }

  @Throttle({ default: { limit: 30, ttl: seconds(60) } })
  @Post('claim')
  claim(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.bags.claim(user.id, id);
  }
}

@Roles('admin')
@Controller('admin/lucky-bag')
export class LuckyBagAdminController {
  constructor(private readonly bags: LuckyBagService) {}

  @MinTier('superadmin')
  @Get()
  async get() {
    return { enabled: await this.bags.enabled() };
  }

  @MinTier('superadmin')
  @Put()
  set(@CurrentUser() user: AuthUser, @Body('enabled') enabled: unknown) {
    return this.bags.setEnabled(enabled === true, user.id);
  }
}
