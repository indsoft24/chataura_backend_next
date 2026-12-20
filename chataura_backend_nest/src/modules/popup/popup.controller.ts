import { Body, Controller, Delete, Get, Param, ParseIntPipe, Post, Put } from '@nestjs/common';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { AuthUser } from '../../common/decorators/current-user.decorator';
import { MinTier } from '../../common/decorators/min-tier.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { PopupService } from './popup.service';

@Controller('popups')
export class PopupController {
  constructor(private readonly popups: PopupService) {}

  /** Called when the app opens; counts as "shown" when a popup comes back. */
  @Get('next')
  next(@CurrentUser() user: AuthUser) {
    return this.popups.next(user.id);
  }
}

@Roles('admin')
@MinTier('superadmin')
@Controller('admin/popups')
export class PopupAdminController {
  constructor(private readonly popups: PopupService) {}

  @Get()
  get() {
    return this.popups.adminGet();
  }

  @Put('settings')
  settings(@CurrentUser() user: AuthUser, @Body() body: { settings?: Record<string, unknown> }) {
    return this.popups.adminUpdateSettings(body?.settings ?? {}, user.id);
  }

  @Post()
  create(@Body() body: Record<string, unknown>) {
    return this.popups.adminSavePopup(body ?? {});
  }

  @Put(':id')
  update(@Param('id', ParseIntPipe) id: number, @Body() body: Record<string, unknown>) {
    return this.popups.adminSavePopup(body ?? {}, BigInt(id));
  }

  @Delete(':id')
  remove(@Param('id', ParseIntPipe) id: number) {
    return this.popups.adminDeletePopup(BigInt(id));
  }

  @Put('offer-packages/:packageId')
  offerPackage(@Param('packageId', ParseIntPipe) packageId: number, @Body() body: Record<string, unknown>) {
    return this.popups.adminSaveOfferPackage(BigInt(packageId), body ?? {});
  }
}
