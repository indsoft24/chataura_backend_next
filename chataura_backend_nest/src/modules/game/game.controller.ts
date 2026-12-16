import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { Throttle, seconds } from '@nestjs/throttler';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { AuthUser } from '../../common/decorators/current-user.decorator';
import { GameService } from './game.service';
import { greedyGameOf } from './game.constants';

@Controller('game')
export class GameController {
  constructor(private readonly games: GameService) {}

  @Throttle({ default: { limit: 240, ttl: seconds(60) } })
  @Get('greedy/state')
  greedyState(@CurrentUser() user: AuthUser, @Query('game') game?: string) {
    return this.games.greedyState(user.id, greedyGameOf(game));
  }

  // Tap game: 30/min tripped on normal fast tapping (ThrottlerException mid-round).
  @Throttle({ default: { limit: 120, ttl: seconds(60) } })
  @Post('greedy/bet')
  greedyBet(
    @CurrentUser() user: AuthUser,
    @Body() body: { item: string; amount: number },
    @Query('game') game?: string,
  ) {
    return this.games.greedyBet(user.id, body.item, Number(body.amount), greedyGameOf(game));
  }

  @Throttle({ default: { limit: 30, ttl: seconds(60) } })
  @Post('greedy/quick-bet')
  greedyQuick(
    @CurrentUser() user: AuthUser,
    @Body() body: { type: string; chip_amount: number },
    @Query('game') game?: string,
  ) {
    return this.games.greedyQuickBet(
      user.id,
      body.type,
      Number(body.chip_amount),
      greedyGameOf(game),
    );
  }

  @Throttle({ default: { limit: 120, ttl: seconds(60) } })
  @Get('greedy/result')
  greedyResult(
    @CurrentUser() user: AuthUser,
    @Query('round_id') roundId: string,
    @Query('game') game?: string,
  ) {
    return this.games.greedyResult(user.id, BigInt(roundId), greedyGameOf(game));
  }

  @Get('greedy/history')
  greedyHistory(@Query('game') game?: string) {
    return this.games.greedyHistory(30, greedyGameOf(game));
  }

  @Get('greedy/leaderboard')
  greedyLeaderboard(@Query('game') game?: string) {
    return this.games.greedyLeaderboard(20, greedyGameOf(game));
  }

  @Throttle({ default: { limit: 240, ttl: seconds(60) } })
  @Get('lucky77/state')
  luckyState(@CurrentUser() user: AuthUser) {
    return this.games.luckyState(user.id);
  }

  @Throttle({ default: { limit: 30, ttl: seconds(60) } })
  @Post('lucky77/bet')
  luckyBet(
    @CurrentUser() user: AuthUser,
    @Body() body: { option: string; amount: number; client_uuid?: string },
  ) {
    return this.games.luckyBet(user.id, body.option, Number(body.amount), body.client_uuid);
  }

  @Throttle({ default: { limit: 120, ttl: seconds(60) } })
  @Get('lucky77/result')
  luckyResult(
    @CurrentUser() user: AuthUser,
    @Query('round_id') roundId: string,
  ) {
    return this.games.luckyResult(user.id, BigInt(roundId));
  }
}
