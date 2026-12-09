import { Module } from '@nestjs/common';
import { WalletModule } from '../wallet/wallet.module';
import { CashCardAppService } from './cash-card-app.service';
import { CashCardAdminService } from './cash-card-admin.service';
import {
  CashCardAdminController,
  CashCardController,
} from './cash-card.controller';
import { CashCardService } from './cash-card.service';

@Module({
  imports: [WalletModule],
  controllers: [CashCardController, CashCardAdminController],
  providers: [CashCardService, CashCardAppService, CashCardAdminService],
  exports: [CashCardService],
})
export class CashCardModule {}
