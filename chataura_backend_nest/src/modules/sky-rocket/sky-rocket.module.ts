import { Injectable, Logger, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { GameModule } from '../game/game.module';
import { GameHistoryModule } from '../game-history/game-history.module';
import { WalletModule } from '../wallet/wallet.module';
import { SkyRocketAdminController, SkyRocketController } from './sky-rocket.controller';
import { SkyRocketService } from './sky-rocket.service';

/** Settles crashed rounds every second (same pattern as Lucky Fruit). */
@Injectable()
export class SkyRocketEngine implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SkyRocketEngine.name);
  private timer?: NodeJS.Timeout;
  constructor(private readonly sr: SkyRocketService) {}
  onModuleInit() {
    this.timer = setInterval(() => void this.sr.tick().catch((e) => this.logger.warn(`tick: ${String(e)}`)), 1000);
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }
}

@Module({
  imports: [WalletModule, GameHistoryModule, GameModule],
  controllers: [SkyRocketController, SkyRocketAdminController],
  providers: [SkyRocketService, SkyRocketEngine],
})
export class SkyRocketModule {}
