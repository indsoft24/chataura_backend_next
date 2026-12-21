import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { Throttle, seconds } from '@nestjs/throttler';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { AuthUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { RoomGiftingService } from './room-gifting.service';
import { RocketLaunchService } from './rocket-launch.service';
import { RoomService } from './room.service';
import { YouTubeSearchService } from './youtube-search.service';
import { RoomRewardService } from './room-reward/room-reward.service';

@Controller()
export class RoomController {
  constructor(
    private readonly rooms: RoomService,
    private readonly gifting: RoomGiftingService,
    private readonly rockets: RocketLaunchService,
    private readonly youtubeSearch: YouTubeSearchService,
    private readonly rewards: RoomRewardService,
  ) {}

  // ---- Room Reward Levels ----

  /** Level progress for the room meter / detail sheet, with the viewer's partner standing. */
  @Get('rooms/:id/reward-progress')
  rewardProgress(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.rewards.progressForRoom(id, user.id);
  }

  /** Levels this room completed and who was paid. */
  @Get('rooms/:id/reward-payouts')
  rewardPayouts(@Param('id') id: string, @Query('limit') limit?: string) {
    return this.rewards.payoutsForRoom(id, Number(limit ?? 50));
  }

  /** Room rewards the signed-in user received (as owner or partner). */
  @Get('users/me/room-rewards')
  myRoomRewards(@CurrentUser() user: AuthUser, @Query('limit') limit?: string) {
    return this.rewards.rewardsForUser(user.id, Number(limit ?? 50));
  }

  @Public()
  @Get('rooms')
  list(
    @CurrentUser() user?: AuthUser,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('sort') sort?: string,
    @Query('country') country?: string,
    @Query('owner_id') ownerId?: string,
    @Query('following') following?: string,
    @Query('friends') friends?: string,
  ) {
    return this.rooms.list({
      page: Number(page ?? 1),
      limit: Number(limit ?? 20),
      sort,
      country,
      owner_id: ownerId,
      following,
      friends,
      viewerId: user?.id,
    });
  }

  @Get('rooms/mine')
  mine(
    @CurrentUser() user: AuthUser,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.rooms.mine(user.id, Number(page ?? 1), Number(limit ?? 50));
  }

  @Public()
  @Get('rooms/themes')
  themes() {
    return this.rooms.themes();
  }

  @Public()
  @Get('rooms/:id')
  show(@Param('id') id: string) {
    return this.rooms.show(id);
  }

  @Post('rooms')
  create(
    @CurrentUser() user: AuthUser,
    @Body()
    body: {
      title: string;
      max_seats?: number;
      settings?: {
        allow_video?: boolean;
        allow_gifts?: boolean;
        allow_games?: boolean;
      };
      cover_image_url?: string;
      image?: string;
      image_url?: string;
      cover?: string;
      thumbnail?: string;
      room_image?: string;
      description?: string;
      tags?: string[];
      allowed_gender?: string;
      country_code?: string;
      allowed_country?: string;
      min_age?: number;
      max_age?: number;
      theme_id?: number;
      /** public | private — default public */
      visibility?: string;
      is_private?: boolean | string;
      password?: string;
      /** direct | request — default request */
      seat_mode?: string;
    },
  ) {
    return this.rooms.create(user.id, body);
  }

  @Patch('rooms/:id')
  update(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.rooms.update(user.id, id, body);
  }

  @Delete('rooms/:id')
  remove(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.rooms.remove(user.id, id);
  }

  @Post('rooms/:id/join')
  join(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body?: { password?: string; rtc_role?: string },
  ) {
    return this.rooms.join(user.id, id, body);
  }

  @Post('rooms/:id/leave')
  leave(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body?: { session_id?: string },
  ) {
    return this.rooms.leave(user.id, id, body?.session_id);
  }

  @Throttle({ default: { limit: 240, ttl: seconds(60) } })
  @Post('rooms/:id/heartbeat')
  heartbeat(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.rooms.heartbeat(user.id, id);
  }

  @Get('rooms/:id/token')
  token(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Query('uid') uid?: string,
  ) {
    return this.rooms.token(user.id, id, uid);
  }

  @Public()
  @Get('rooms/:id/users')
  users(@Param('id') id: string, @Query('page') page?: string, @Query('limit') limit?: string) {
    return this.rooms.users(id, Number(page) || 1, Number(limit) || 0);
  }

  @Get('rooms/:id/is-blocked')
  isBlocked(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.rooms.isBlocked(user.id, id);
  }

  @Get('rooms/:id/staff')
  staff(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.rooms.staffList(user.id, id);
  }

  @Get('rooms/:id/blocked-users')
  blockedUsers(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.rooms.blockedUsers(user.id, id);
  }

  @Post('rooms/:id/block')
  block(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: { user_id: number | string; reason?: string },
  ) {
    return this.rooms.block(user.id, id, BigInt(body.user_id), body.reason);
  }

  @Post('rooms/:id/kick')
  kick(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: { user_id: number | string; reason?: string },
  ) {
    return this.rooms.kick(user.id, id, BigInt(body.user_id), body.reason);
  }

  @Post('rooms/:id/unblock')
  unblock(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: { user_id: number | string },
  ) {
    return this.rooms.unblock(user.id, id, BigInt(body.user_id));
  }

  @Delete('rooms/:id/block/:userId')
  unblockDelete(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('userId') userId: string,
  ) {
    return this.rooms.unblock(user.id, id, BigInt(userId));
  }

  @Post('rooms/:id/co-host')
  coHost(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body()
    body: { target_uid?: number | string; user_id?: number | string },
  ) {
    return this.rooms.setCoHost(
      user.id,
      id,
      BigInt(String(body.target_uid ?? body.user_id)),
    );
  }

  @Delete('rooms/:id/co-host')
  clearCoHost(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.rooms.clearCoHost(user.id, id);
  }

  @Post('rooms/:id/admins')
  addAdmin(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body()
    body: { target_uid?: number | string; user_id?: number | string },
  ) {
    return this.rooms.addStaffAdmin(
      user.id,
      id,
      BigInt(String(body.target_uid ?? body.user_id)),
    );
  }

  @Delete('rooms/:id/admins/:userId')
  removeAdmin(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('userId') userId: string,
  ) {
    return this.rooms.removeStaffAdmin(user.id, id, BigInt(userId));
  }

  @Post('rooms/:id/transfer-host')
  transferHost(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body()
    body: {
      target_uid?: number | string;
      new_host_user_id?: number | string;
      user_id?: number | string;
    },
  ) {
    return this.rooms.transferHost(
      user.id,
      id,
      BigInt(String(body.target_uid ?? body.new_host_user_id ?? body.user_id)),
    );
  }

  @Public()
  @Throttle({ default: { limit: 240, ttl: seconds(60) } })
  @Get('rooms/:id/seats')
  seats(@CurrentUser() user: AuthUser | undefined, @Param('id') id: string) {
    return this.rooms.seats(user?.id ?? null, id);
  }

  @Post('rooms/:id/seats/:seatIndex/take')
  take(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('seatIndex') seatIndex: string,
  ) {
    return this.rooms.takeSeat(user.id, id, Number(seatIndex));
  }

  @Post('rooms/:id/seats/:seatIndex/assign')
  assign(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('seatIndex') seatIndex: string,
    @Body() body: { user_id: number | string },
  ) {
    return this.rooms.assignSeat(
      user.id,
      id,
      Number(seatIndex),
      BigInt(body.user_id),
    );
  }

  @Post('rooms/:id/seats/leave')
  leaveSeat(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.rooms.leaveSeat(user.id, id);
  }

  @Delete('rooms/:id/seats/:seatIndex')
  freeSeat(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('seatIndex') seatIndex: string,
  ) {
    return this.rooms.freeSeat(user.id, id, Number(seatIndex));
  }

  @Patch('rooms/:id/seats/:seatIndex/lock')
  lock(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('seatIndex') seatIndex: string,
    @Body() body: { locked: boolean },
  ) {
    return this.rooms.lockSeat(user.id, id, Number(seatIndex), !!body?.locked);
  }

  @Patch('rooms/:id/seats/:seatIndex/mute')
  mute(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('seatIndex') seatIndex: string,
    @Body() body: { muted: boolean },
  ) {
    return this.rooms.muteSeat(user.id, id, Number(seatIndex), !!body.muted);
  }

  @Post('rooms/:id/seats/reduce')
  reduce(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.rooms.reduceSeats(user.id, id);
  }

  /** Host-only: set absolute stage capacity (1–20). Expands or shrinks seat rows. */
  @Post('rooms/:id/seats/capacity')
  setCapacity(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: { max_seats?: number; maxSeats?: number },
  ) {
    const raw = body?.max_seats ?? body?.maxSeats;
    return this.rooms.setSeatCapacity(user.id, id, Number(raw));
  }

  @Get('rooms/:id/gifts/stats')
  giftStats(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.gifting.giftStats(user.id, id);
  }

  @Public()
  @Get('gift-types')
  giftTypes() {
    return this.gifting.giftTypes();
  }

  @Get('rooms/:id/rocket')
  rocketState(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.rockets.state(user.id, id);
  }

  @Post('rooms/:id/rocket/admins')
  addRocketAdmin(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: { user_id: number | string },
  ) {
    return this.rockets.addAdmin(user.id, id, BigInt(body.user_id));
  }

  @Delete('rooms/:id/rocket/admins/:userId')
  removeRocketAdmin(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('userId') userId: string,
  ) {
    return this.rockets.removeAdmin(user.id, id, BigInt(userId));
  }

  @Throttle({ default: { limit: 10, ttl: seconds(60) } })
  @Post('rooms/:id/rocket/level')
  selectRocketLevel(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: { level: number | string },
  ) {
    return this.rockets.selectLevel(user.id, id, Number(body.level));
  }

  @Throttle({ default: { limit: 6, ttl: seconds(60) } })
  @Post('rooms/:id/rocket/launch')
  launchRocket(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.rockets.launch(user.id, id);
  }

  @Throttle({ default: { limit: 20, ttl: seconds(60) } })
  @Post('rooms/:id/rocket/contribute')
  contributeRocket(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body()
    body: { coins: number | string; idempotency_key?: string },
  ) {
    return this.rockets.contribute(
      user.id,
      id,
      Number(body.coins),
      String(body.idempotency_key ?? ''),
    );
  }

  @Get('rooms/:id/rocket/launches/:launchId')
  rocketLaunch(
    @Param('id') id: string,
    @Param('launchId') launchId: string,
  ) {
    return this.rockets.getLaunch(id, launchId);
  }

  @Throttle({ default: { limit: 30, ttl: seconds(60) } })
  @Post('rooms/:id/gifts/send')
  sendGift(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body()
    body: {
      gift_id: number | string;
      receiver_id: number | string;
      quantity?: number;
      gift_name?: string;
      gift_key?: string;
      gift_category?: string;
      expected_coin_cost?: number | string;
    },
  ) {
    return this.gifting.sendRoomGift(user.id, id, body);
  }

  @Throttle({ default: { limit: 20, ttl: seconds(60) } })
  @Post('gifts/send-batch')
  sendBatch(
    @CurrentUser() user: AuthUser,
    @Body()
    body: {
      gift_id: number | string;
      receiver_ids: Array<number | string>;
      quantity?: number;
      room_id: string;
      gift_name?: string;
      gift_key?: string;
      gift_category?: string;
      expected_coin_cost?: number | string;
    },
  ) {
    return this.gifting.sendBatchGift(user.id, body);
  }

  @Public()
  @Get('stickers')
  stickers(@CurrentUser() user?: AuthUser) {
    return this.rooms.stickers(user?.id ?? null);
  }

  @Throttle({ default: { limit: 20, ttl: seconds(60) } })
  @Post('stickers/:id/purchase')
  purchaseSticker(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.rooms.purchaseSticker(user.id, BigInt(id));
  }

  @Throttle({ default: { limit: 30, ttl: seconds(60) } })
  @Post('rooms/:id/stickers/send')
  sendSticker(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body()
    body: {
      sticker_id: number | string;
      receiver_id?: number;
      quantity?: number;
    },
  ) {
    return this.rooms.sendSticker(user.id, id, body);
  }

  @Public()
  @Get('youtube/search')
  searchYouTube(@Query('q') query?: string) {
    return this.youtubeSearch.search(query || '');
  }
}
