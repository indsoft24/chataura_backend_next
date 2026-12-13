import { Body, Controller, Get, Param, Post, Put, Query } from '@nestjs/common';
import { Throttle, seconds } from '@nestjs/throttler';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { AuthUser } from '../../common/decorators/current-user.decorator';
import { MinTier } from '../../common/decorators/min-tier.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { CashCardAdminService } from './cash-card-admin.service';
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
    @Query()
    q: {
      before?: string;
      limit?: string;
      kind?: string;
      other_user_id?: string;
    },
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
  redeem(
    @CurrentUser() user: AuthUser,
    @Body() body: { package_id?: unknown; request_id?: unknown },
  ) {
    return this.app.redeem(user.id, body ?? {});
  }

  @Throttle({ default: { limit: 20, ttl: seconds(60) } })
  @Get('seller-lookup')
  sellerLookup(
    @CurrentUser() user: AuthUser,
    @Query('display_id') displayId: string,
  ) {
    return this.app.findSeller(user.id, displayId);
  }

  @Throttle({ default: { limit: 10, ttl: seconds(60) } })
  @Post('cash-out')
  cashOut(
    @CurrentUser() user: AuthUser,
    @Body()
    body: { seller_id?: unknown; amount_paise?: unknown; request_id?: unknown },
  ) {
    return this.app.cashOut(user.id, body ?? {});
  }

  @Get('seller/summary')
  sellerSummary(@CurrentUser() user: AuthUser) {
    return this.app.sellerSummary(user.id);
  }
}

/** Panel side. Viewing and normal fixes: CEO and up; settings: superadmin; big amounts: superadmin (checked in the service). */
@Roles('admin')
@Controller('admin/cash-card')
export class CashCardAdminController {
  constructor(private readonly admin: CashCardAdminService) {}

  @MinTier('superadmin')
  @Get('settings')
  settings() {
    return this.admin.getSettings();
  }

  @MinTier('superadmin')
  @Put('settings')
  updateSettings(
    @CurrentUser() user: AuthUser,
    @Body() body: { settings?: Record<string, unknown> },
  ) {
    return this.admin.updateSettings(user, body);
  }

  @MinTier('ceo')
  @Get('dashboard')
  dashboard() {
    return this.admin.dashboard();
  }

  @MinTier('ceo')
  @Get('user')
  user(@Query('q') q: string) {
    return this.admin.user(q);
  }

  @MinTier('ceo')
  @Get('team')
  team(@Query() q: Record<string, string | undefined>) {
    return this.admin.teamChildren(q);
  }

  @MinTier('ceo')
  @Get('ledger')
  ledger(@Query() q: Record<string, string | undefined>) {
    return this.admin.ledgerList(q);
  }

  @MinTier('ceo')
  @Get('ledger/export')
  ledgerExport(@Query() q: Record<string, string | undefined>) {
    return this.admin.ledgerCsv(q);
  }

  @MinTier('ceo')
  @Get('source')
  source(@Query('q') q: string) {
    return this.admin.source(q);
  }

  @MinTier('ceo')
  @Post('source/:id/reverse')
  reverse(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: { reason?: unknown; preview?: unknown },
  ) {
    return this.admin.reverse(user, id, body ?? {});
  }

  @MinTier('ceo')
  @Post('adjust')
  adjust(@CurrentUser() user: AuthUser, @Body() body: Record<string, unknown>) {
    return this.admin.adjust(user, body ?? {});
  }

  @MinTier('ceo')
  @Get('sellers')
  sellers(@Query() q: { page?: string; q?: string; all?: string }) {
    return this.admin.sellers(q);
  }

  @MinTier('ceo')
  @Post('settle')
  settle(@CurrentUser() user: AuthUser, @Body() body: Record<string, unknown>) {
    return this.admin.settle(user, body ?? {});
  }
}
