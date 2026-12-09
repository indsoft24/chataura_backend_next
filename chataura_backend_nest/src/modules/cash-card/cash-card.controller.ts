import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { Throttle, seconds } from '@nestjs/throttler';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { AuthUser } from '../../common/decorators/current-user.decorator';
import { CashCardAppService } from './cash-card-app.service';

@Controller('cash-card')
export class CashCardController {
  constructor(private readonly app: CashCardAppService) {}

  @Get('summary')
  summary(@CurrentUser() user: AuthUser) {
    return this.app.summary(user.id);
  }

  @Get('history')
  history(
    @CurrentUser() user: AuthUser,
    @Query() q: { before?: string; limit?: string; kind?: string; other_user_id?: string },
  ) {
    return this.app.history(user.id, q);
  }

  @Get('team')
  team(@CurrentUser() user: AuthUser, @Query('page') page?: string) {
    return this.app.team(user.id, { page });
  }

  @Get('redeem-packages')
  redeemPackages(@CurrentUser() user: AuthUser) {
    return this.app.redeemPackages(user.id);
  }

  @Throttle({ default: { limit: 10, ttl: seconds(60) } })
  @Post('redeem')
  redeem(@CurrentUser() user: AuthUser, @Body() body: { package_id?: unknown; request_id?: unknown }) {
    return this.app.redeem(user.id, body ?? {});
  }

  @Throttle({ default: { limit: 20, ttl: seconds(60) } })
  @Get('seller-lookup')
  sellerLookup(@CurrentUser() user: AuthUser, @Query('display_id') displayId: string) {
    return this.app.findSeller(user.id, displayId);
  }

  @Throttle({ default: { limit: 10, ttl: seconds(60) } })
  @Post('cash-out')
  cashOut(
    @CurrentUser() user: AuthUser,
    @Body() body: { seller_id?: unknown; amount_paise?: unknown; request_id?: unknown },
  ) {
    return this.app.cashOut(user.id, body ?? {});
  }

  @Get('seller/summary')
  sellerSummary(@CurrentUser() user: AuthUser) {
    return this.app.sellerSummary(user.id);
  }
}
