import { Module } from '@nestjs/common';
import { SvipModule } from '../svip/svip.module';
import { RechargeRewardAdminController, RechargeRewardController } from './recharge-reward.controller';
import { RechargeRewardService } from './recharge-reward.service';

@Module({
  imports: [SvipModule],
  controllers: [RechargeRewardController, RechargeRewardAdminController],
  providers: [RechargeRewardService],
  exports: [RechargeRewardService],
})
export class RechargeRewardModule {}
