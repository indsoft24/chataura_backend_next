import { Module } from '@nestjs/common';
import { WalletModule } from '../wallet/wallet.module';
import { CashCardAppService } from './cash-card-app.service';
import { CashCardController } from './cash-card.controller';
import { CashCardService } from './cash-card.service';

@Module({
  imports: [WalletModule],
  controllers: [CashCardController],
  providers: [CashCardService, CashCardAppService],
  exports: [CashCardService],
})
export class CashCardModule {}
