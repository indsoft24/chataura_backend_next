import { Module } from '@nestjs/common';
import { RechargeRewardModule } from '../recharge-reward/recharge-reward.module';
import { PopupAdminController, PopupController } from './popup.controller';
import { PopupService } from './popup.service';

@Module({
  imports: [RechargeRewardModule],
  controllers: [PopupController, PopupAdminController],
  providers: [PopupService],
})
export class PopupModule {}
