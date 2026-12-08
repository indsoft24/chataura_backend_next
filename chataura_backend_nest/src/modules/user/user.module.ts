import { Module } from '@nestjs/common';
import { UserController } from './user.controller';
import { UserService } from './user.service';
import { TestDevicesService } from './test-devices.service';
import { WalletModule } from '../wallet/wallet.module';

@Module({
  imports: [WalletModule],
  controllers: [UserController],
  providers: [UserService, TestDevicesService],
  exports: [UserService, TestDevicesService],
})
export class UserModule {}
