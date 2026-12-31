import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { PrismaModule } from './common/prisma/prisma.module';
import { RedisModule } from './common/redis/redis.module';
import { RedisService } from './common/redis/redis.service';
import { RedisThrottlerStorage } from './common/throttler/redis-throttler.storage';
import { FcmModule } from './common/fcm/fcm.module';
import { OnlinePresenceModule } from './common/presence/online-presence.module';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { RolesGuard } from './common/guards/roles.guard';
import { EmailVerifiedGuard } from './common/guards/email-verified.guard';
import { HealthController } from './health/health.controller';
import { AuthModule } from './modules/auth/auth.module';
import { UserModule } from './modules/user/user.module';
import { WalletModule } from './modules/wallet/wallet.module';
import { RoomModule } from './modules/room/room.module';
import { GameModule } from './modules/game/game.module';
import { ChatModule } from './modules/chat/chat.module';
import { CallModule } from './modules/call/call.module';
import { MediaModule } from './modules/media/media.module';
import { ThrottlerModule, seconds } from '@nestjs/throttler';
import { AppThrottlerGuard } from './common/guards/app-throttler.guard';
import { AgencyModule } from './modules/agency/agency.module';
import { GamificationModule } from './modules/gamification/gamification.module';
import { AdminModule } from './modules/admin/admin.module';
import { RelationshipModule } from './modules/relationship/relationship.module';
import { RankingsModule } from './modules/rankings/rankings.module';
import { FxAssetsModule } from './modules/fx-assets/fx-assets.module';
import { WebModule } from './modules/web/web.module';
import { AppThemeModule } from './modules/app-theme/app-theme.module';
import { RewardsModule } from './modules/rewards/rewards.module';
import { SvipModule } from './modules/svip/svip.module';
import { CashCardModule } from './modules/cash-card/cash-card.module';
import { MedalModule } from './modules/medal/medal.module';
import { DiceModule } from './modules/dice/dice.module';
import { BattleModule } from './modules/battle/battle.module';
import { SlotModule } from './modules/slot/slot.module';
import { LuckyFruitModule } from './modules/lucky-fruit/lucky-fruit.module';
import { TeenPattiModule } from './modules/teen-patti/teen-patti.module';
import { SkyRocketModule } from './modules/sky-rocket/sky-rocket.module';
import { MusicalChairModule } from './modules/musical-chair/musical-chair.module';
import { LuckyBagModule } from './modules/lucky-bag/lucky-bag.module';
import { GoldMineModule } from './modules/gold-mine/gold-mine.module';
import { RechargeRewardModule } from './modules/recharge-reward/recharge-reward.module';
import { PopupModule } from './modules/popup/popup.module';
import { LevelRewardModule } from './modules/level-reward/level-reward.module';
import { RechargeLevelModule } from './modules/recharge-level/recharge-level.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ScheduleModule.forRoot(),
    ThrottlerModule.forRootAsync({
      inject: [RedisService],
      useFactory: (redis: RedisService) => ({
        throttlers: [
          {
            name: 'default',
            ttl: seconds(60),
            limit: 120, // baseline global rate limit
          },
        ],
        // Counts live in Redis (shared by every API container, survive restarts); memory if Redis is down.
        storage: new RedisThrottlerStorage(() => redis.getClient()),
      }),
    }),
    PrismaModule,
    RedisModule,
    FcmModule,
    OnlinePresenceModule,
    AuthModule,
    UserModule,
    WalletModule,
    RoomModule,
    GameModule,
    ChatModule,
    CallModule,
    MediaModule,
    AgencyModule,
    GamificationModule,
    RelationshipModule,
    RankingsModule,
    FxAssetsModule,
    AdminModule,
    WebModule,
    AppThemeModule,
    RewardsModule,
    SvipModule,
    CashCardModule,
    MedalModule,
    DiceModule,
    MusicalChairModule,
    LuckyBagModule,
    BattleModule,
    SlotModule,
    LuckyFruitModule,
    TeenPattiModule,
    SkyRocketModule,
    GoldMineModule,
    RechargeRewardModule,
    PopupModule,
    RechargeLevelModule,
    LevelRewardModule,
  ],
  controllers: [HealthController],
  providers: [
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: EmailVerifiedGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_GUARD, useClass: AppThrottlerGuard },
  ],
})
export class AppModule {}
