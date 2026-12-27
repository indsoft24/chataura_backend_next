import { Module } from '@nestjs/common';
import { WalletModule } from '../wallet/wallet.module';
import { RechargeLevelAdminController, RechargeLevelController } from './recharge-level.controller';
import { RechargeLevelService } from './recharge-level.service';

@Module({
  imports: [WalletModule],
  controllers: [RechargeLevelController, RechargeLevelAdminController],
  providers: [RechargeLevelService],
})
export class RechargeLevelModule {}
