import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { cachedAdminSettings } from '../../common/cache/admin-settings-cache';
import { roomBannerSettings } from '../../common/fcm/room-banner.rules';
import { RoomBannerService } from '../../common/fcm/room-banner.service';
import { PrismaService } from '../../common/prisma/prisma.service';

const GAME_NAMES: Record<string, string> = {
  greedy: 'Greedy',
  greedy_xmas: 'Greedy Christmas',
  lucky77: 'Lucky 77',
  lucky_fruit: 'Lucky Fruit',
  lucky_spin: 'Lucky Spin',
  slot: 'Lucky Slots',
  teen_patti: '3 Patti',
  sky_rocket: 'Sky Rocket',
};

/** Every 15 s: the biggest new game win becomes a room banner. Reads the history every game already writes. */
@Injectable()
export class GameWinBannerService {
  private readonly logger = new Logger(GameWinBannerService.name);
  /** Last history row looked at; null = start from now. */
  private lastId: bigint | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly banner: RoomBannerService,
  ) {}

  @Cron('*/15 * * * * *')
  async sweep() {
    try {
      const s = roomBannerSettings((await cachedAdminSettings(this.prisma))?.extraSettings);
      if (!s.enabled) {
        this.lastId = null;
        return;
      }
      const newest = (await this.prisma.gameHistory.findFirst({ orderBy: { id: 'desc' }, select: { id: true } }))?.id ?? 0n;
      const from = this.lastId;
      this.lastId = newest;
      if (from === null || newest <= from) return;
      const wins = await this.prisma.gameHistory.findMany({
        where: { id: { gt: from, lte: newest }, net: { gte: BigInt(Math.ceil(s.winMinCoins)) } },
        orderBy: { net: 'desc' },
        take: 5,
        select: { userId: true, game: true, net: true },
      });
      for (const w of wins) {
        // "Go" needs a room: the one the winner is in now.
        const at = await this.prisma.roomMember.findFirst({
          where: { userId: w.userId, isActive: true, room: { isPrivate: false, isLive: true, endedAt: null } },
          select: { roomId: true },
        });
        if (!at) continue;
        await this.banner.announce(at.roomId, {
          kind: 'game_win',
          coins: Number(w.net),
          userId: w.userId,
          giftName: GAME_NAMES[w.game] ?? 'a game',
        });
        return;
      }
    } catch (e) {
      this.logger.warn(`game win banner failed: ${String(e)}`);
    }
  }
}
