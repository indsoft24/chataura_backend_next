import { Body, Controller, Get, Post, Put, Query } from '@nestjs/common';
import { Throttle, seconds } from '@nestjs/throttler';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { AuthUser } from '../../common/decorators/current-user.decorator';
import { MinTier } from '../../common/decorators/min-tier.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { TeenPattiService } from './teen-patti.service';

@Controller('games/teen-patti')
export class TeenPattiController {
  constructor(private readonly tp: TeenPattiService) {}

  @Throttle({ default: { limit: 120, ttl: seconds(60) } })
  @Get()
  state(@CurrentUser() user: AuthUser) {
    return this.tp.state(user.id);
  }

  @Throttle({ default: { limit: 120, ttl: seconds(60) } })
  @Get('result')
  result(@CurrentUser() user: AuthUser, @Query('round_id') roundId?: string) {
    return this.tp.result(user.id, BigInt(/^\d{1,18}$/.test(roundId ?? '') ? (roundId as string) : '0'));
  }

  @Throttle({ default: { limit: 240, ttl: seconds(60) } })
  @Post('bet')
  bet(@CurrentUser() user: AuthUser, @Body() body: { hand?: unknown; amount?: unknown; request_id?: unknown }) {
    return this.tp.bet(user.id, body?.hand, body?.amount, body?.request_id);
  }
}

@Roles('admin')
@Controller('admin/teen-patti')
export class TeenPattiAdminController {
  constructor(private readonly tp: TeenPattiService) {}

  @MinTier('superadmin')
  @Get()
  get() {
    return this.tp.adminView();
  }

  @MinTier('superadmin')
  @Get('stats')
  stats() {
    return this.tp.adminStats();
  }

  @MinTier('superadmin')
  @Put()
  set(@CurrentUser() user: AuthUser, @Body() body: Record<string, unknown>) {
    return this.tp.updateSettings(body ?? {}, user.id);
  }
}
