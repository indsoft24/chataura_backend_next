import { Module } from '@nestjs/common';
import { CashCardService } from './cash-card.service';

@Module({
  providers: [CashCardService],
  exports: [CashCardService],
})
export class CashCardModule {}
