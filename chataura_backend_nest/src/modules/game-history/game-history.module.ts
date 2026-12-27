import { Module } from '@nestjs/common';
import { GameHistoryAdminController, GameHistoryController } from './game-history.controller';
import { GameHistoryService } from './game-history.service';
import { GameWinBannerService } from './game-win-banner.service';

@Module({
  controllers: [GameHistoryController, GameHistoryAdminController],
  providers: [GameHistoryService, GameWinBannerService],
  exports: [GameHistoryService],
})
export class GameHistoryModule {}
