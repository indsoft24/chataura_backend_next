import { Module } from '@nestjs/common';
import { RewardHistoryAdminController, RewardHistoryController } from './reward-history.controller';
import { RewardHistoryService } from './reward-history.service';

@Module({
  controllers: [RewardHistoryController, RewardHistoryAdminController],
  providers: [RewardHistoryService],
})
export class RewardsModule {}
