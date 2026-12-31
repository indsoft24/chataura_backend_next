import { Injectable, Logger, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { GameModule } from '../game/game.module';
import { GameHistoryModule } from '../game-history/game-history.module';
import { WalletModule } from '../wallet/wallet.module';
import { TeenPattiAdminController, TeenPattiController } from './teen-patti.controller';
import { TeenPattiService } from './teen-patti.service';

/** Deals due rounds every second (same pattern as Lucky Fruit). */
@Injectable()
export class TeenPattiEngine implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TeenPattiEngine.name);
  private timer?: NodeJS.Timeout;
  constructor(private readonly tp: TeenPattiService) {}
  onModuleInit() {
    this.timer = setInterval(() => void this.tp.tick().catch((e) => this.logger.warn(`tick: ${String(e)}`)), 1000);
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }
}

@Module({
  imports: [WalletModule, GameHistoryModule, GameModule],
  controllers: [TeenPattiController, TeenPattiAdminController],
  providers: [TeenPattiService, TeenPattiEngine],
})
export class TeenPattiModule {}
