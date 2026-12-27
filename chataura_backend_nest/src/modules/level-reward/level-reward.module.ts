import { Module } from '@nestjs/common';
import { WalletModule } from '../wallet/wallet.module';
import { LevelRewardAdminController, LevelRewardController } from './level-reward.controller';
import { LevelRewardService } from './level-reward.service';

@Module({
  imports: [WalletModule],
  controllers: [LevelRewardController, LevelRewardAdminController],
  providers: [LevelRewardService],
})
export class LevelRewardModule {}
