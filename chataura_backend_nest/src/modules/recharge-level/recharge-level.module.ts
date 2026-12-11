import { Module } from '@nestjs/common';
import { RechargeLevelAdminController, RechargeLevelController } from './recharge-level.controller';
import { RechargeLevelService } from './recharge-level.service';

@Module({
  controllers: [RechargeLevelController, RechargeLevelAdminController],
  providers: [RechargeLevelService],
})
export class RechargeLevelModule {}
