jest.mock('@nestjs/schedule', () => ({ Cron: () => () => undefined }));
jest.mock('../../common/fcm/room-banner.service', () => ({ RoomBannerService: class {} }));
jest.mock('../../common/prisma/prisma.service', () => ({ PrismaService: class {} }));
import { clearAdminSettingsCache } from '../../common/cache/admin-settings-cache';
import { GameWinBannerService } from './game-win-banner.service';

it('skips old wins, then shows the biggest new win whose winner is in an open room', async () => {
  clearAdminSettingsCache();
  let newest = 10n;
  const asked: unknown[] = [];
  const prisma = {
    adminSetting: { findUnique: async () => ({ extraSettings: { room_banner_enabled: true } }) },
    gameHistory: {
      findFirst: async () => ({ id: newest }),
      findMany: async (q: { where: { id: unknown } }) => (asked.push(q.where.id), [
        { userId: 1n, game: 'slot', net: 9_000_000n },
        { userId: 2n, game: 'greedy', net: 6_000_000n },
      ]),
    },
    roomMember: { findFirst: async (q: { where: { userId: bigint } }) => (q.where.userId === 2n ? { roomId: 'r' } : null) },
  };
  const announce = jest.fn(async () => undefined);
  const svc = new GameWinBannerService(prisma as never, { announce } as never);
  await svc.sweep();
  expect(announce).not.toHaveBeenCalled(); // first look only marks the place
  newest = 12n;
  await svc.sweep();
  expect(asked).toEqual([{ gt: 10n, lte: 12n }]);
  expect(announce).toHaveBeenCalledTimes(1);
  expect(announce).toHaveBeenCalledWith('r', { kind: 'game_win', coins: 6_000_000, userId: 2n, giftName: 'Greedy' });
  await svc.sweep(); // nothing new
  expect(announce).toHaveBeenCalledTimes(1);
});
