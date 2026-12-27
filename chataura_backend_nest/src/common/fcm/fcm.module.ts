import { Global, Module } from '@nestjs/common';
import { FcmService } from './fcm.service';
import { RealtimeService } from './realtime.service';
import { RoomBannerService } from './room-banner.service';

@Global()
@Module({
  providers: [FcmService, RealtimeService, RoomBannerService],
  exports: [FcmService, RealtimeService, RoomBannerService],
})
export class FcmModule {}
