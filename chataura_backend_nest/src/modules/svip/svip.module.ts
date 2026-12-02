import { Module } from '@nestjs/common';
import { MediaModule } from '../media/media.module';
import { WalletModule } from '../wallet/wallet.module';
import { SvipAdminService } from './svip-admin.service';
import {
  SvipAdminController,
  SvipController,
  SvipExtrasController,
  SvipPrivilegesController,
  SvipSellerController,
} from './svip.controller';
import { SvipExtrasService } from './svip-extras.service';
import { SvipPrivilegesService } from './svip-privileges.service';
import { SvipSellerService } from './svip-seller.service';
import { SvipService } from './svip.service';

@Module({
  imports: [WalletModule, MediaModule],
  controllers: [SvipController, SvipAdminController, SvipPrivilegesController, SvipSellerController, SvipExtrasController],
  providers: [SvipService, SvipAdminService, SvipPrivilegesService, SvipSellerService, SvipExtrasService],
  exports: [SvipService, SvipExtrasService],
})
export class SvipModule {}
