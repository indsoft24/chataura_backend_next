import { BadRequestException, NotFoundException } from '@nestjs/common';
import { RewardHistoryAdminController } from './reward-history.controller';

// Only the controller logic is under test; keep Redis / Prisma clients out of the import graph.
jest.mock('./reward-history.service', () => ({ RewardHistoryService: class {} }));
jest.mock('../../common/prisma/prisma.service', () => ({ PrismaService: class {} }));

describe('RewardHistoryAdminController', () => {
  const history = jest.fn().mockResolvedValue({ items: [], next_cursor: null, summary: null });
  const findUnique = jest.fn();
  const ctrl = new RewardHistoryAdminController(
    { history } as never,
    { user: { findUnique } } as never,
  );

  beforeEach(() => jest.clearAllMocks());

  it('rejects a bad id and an unknown user', async () => {
    await expect(ctrl.earnings('abc')).rejects.toBeInstanceOf(BadRequestException);
    findUnique.mockResolvedValueOnce(null);
    await expect(ctrl.earnings('5')).rejects.toBeInstanceOf(NotFoundException);
    expect(history).not.toHaveBeenCalled();
  });

  it('pages every source (v2) in IST, 50 rows, and returns exact balances', async () => {
    findUnique.mockResolvedValueOnce({
      id: 7n, displayId: '1007', displayName: 'A', email: null, avatarUrl: null,
      walletBalance: 1234567n, gems: 3n,
    });
    const r = await ctrl.earnings('7', 'cur', 'cash');
    expect(history).toHaveBeenCalledWith(7n, {
      cursor: 'cur', limit: 50, category: 'cash', tzOffsetMinutes: 330, fresh: false, v2: true,
    });
    expect(r.user.coin_balance).toBe(1234567);
  });
});
