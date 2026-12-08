import { BadRequestException, Body, Controller, Delete, Get, Param, Post, Query } from '@nestjs/common';
import { Roles } from '../../common/decorators/roles.decorator';
import { MinTier } from '../../common/decorators/min-tier.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { AuthUser } from '../../common/decorators/current-user.decorator';
import { TestDevicesService } from '../user/test-devices.service';

const idOf = (raw: string) => {
  if (!/^\d{1,18}$/.test(String(raw ?? ''))) {
    throw new BadRequestException({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid id.' } });
  }
  return BigInt(raw);
};

/** Team test phones: superadmin only. */
@Roles('admin')
@MinTier('superadmin')
@Controller('admin/test-devices')
export class AdminTestDevicesController {
  constructor(private readonly testDevices: TestDevicesService) {}

  @Get()
  list() {
    return this.testDevices.list();
  }

  /** Phones a user has logged in on, to pick from. */
  @Get('user-devices')
  userDevices(@Query('user_id') userId: string) {
    return this.testDevices.devicesOfUser(idOf(userId));
  }

  @Post()
  add(@CurrentUser() admin: AuthUser, @Body() body: { auth_device_id?: unknown; label?: unknown; days?: unknown }) {
    return this.testDevices.add(admin.id, body ?? {});
  }

  @Delete(':id')
  remove(@CurrentUser() admin: AuthUser, @Param('id') id: string) {
    return this.testDevices.remove(admin.id, idOf(id));
  }
}
