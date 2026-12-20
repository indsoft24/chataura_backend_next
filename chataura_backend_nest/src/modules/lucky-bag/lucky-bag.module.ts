import { Module } from '@nestjs/common';
import { WalletModule } from '../wallet/wallet.module';
import { LuckyBagAdminController, LuckyBagController } from './lucky-bag.controller';
import { LuckyBagService } from './lucky-bag.service';

@Module({
  imports: [WalletModule],
  controllers: [LuckyBagController, LuckyBagAdminController],
  providers: [LuckyBagService],
})
export class LuckyBagModule {}
