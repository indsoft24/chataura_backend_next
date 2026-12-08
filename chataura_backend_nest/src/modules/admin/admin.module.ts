import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { MediaModule } from '../media/media.module';
import { WalletModule } from '../wallet/wallet.module';
import { RoomModule } from '../room/room.module';
import { FxAssetsModule } from '../fx-assets/fx-assets.module';
import { AdminApprovalController, AdminApprovalInterceptor } from './admin-approval';
import { AdminCatalogService } from './admin-catalog.service';
import { AdminController } from './admin.controller';
import { AdminTestDevicesController } from './admin-test-devices.controller';
import { UserModule } from '../user/user.module';
import { AdminRechargeService } from './admin-recharge.service';
import { AdminService } from './admin.service';
import { AdminPrivateFramesService } from './admin-private-frames.service';

@Module({
  imports: [MediaModule, WalletModule, RoomModule, FxAssetsModule, UserModule],
  controllers: [AdminController, AdminApprovalController, AdminTestDevicesController],
  providers: [
    AdminService,
    AdminCatalogService,
    AdminRechargeService,
    AdminPrivateFramesService,
    { provide: APP_INTERCEPTOR, useClass: AdminApprovalInterceptor },
  ],
  exports: [AdminService, AdminCatalogService],
})
export class AdminModule {}
