import { Module } from '@nestjs/common';
import { AdminAppThemeController, AppThemeController } from './app-theme.controller';
import { AppThemeService } from './app-theme.service';

@Module({
  controllers: [AppThemeController, AdminAppThemeController],
  providers: [AppThemeService],
})
export class AppThemeModule {}
