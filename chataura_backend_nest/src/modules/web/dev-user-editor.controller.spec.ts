import { BadRequestException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { DevUserEditorController, toFieldValue } from './dev-user-editor.controller';

jest.mock('@nestjs/config', () => ({ ConfigService: class {} })); // this local node cannot require the ESM build

const KEY = 'k'.repeat(40);
const PASS = 'correct-horse-battery';
const make = (env: Record<string, string>, prisma: any = {}) =>
  new DevUserEditorController(prisma, { get: (k: string) => env[k] } as any);

describe('DevUserEditorController', () => {
  it('hides the page when env is missing or the key is wrong', () => {
    const res: any = { header: () => res, type: () => res, send: jest.fn() };
    expect(() => make({}).page(KEY, res)).toThrow(NotFoundException);
    expect(() => make({ DEV_EDITOR_KEY: KEY, DEV_EDITOR_PASSWORD: PASS }).page('x', res)).toThrow(NotFoundException);
    make({ DEV_EDITOR_KEY: KEY, DEV_EDITOR_PASSWORD: PASS }).page(KEY, res);
    expect(res.send).toHaveBeenCalled();
  });

  it('rejects a wrong password and locked fields', async () => {
    const prisma = { user: { findUnique: jest.fn().mockResolvedValue({}), update: jest.fn() } };
    const c = make({ DEV_EDITOR_KEY: KEY, DEV_EDITOR_PASSWORD: PASS }, prisma);
    await expect(c.search(KEY, 'nope', 'a')).rejects.toThrow(UnauthorizedException);
    await expect(c.update(KEY, PASS, '1', { walletBalance: '999' })).rejects.toThrow(BadRequestException);
    await c.update(KEY, PASS, '1', { name: 'New', level: '5', isOnline: 'false', bio: '' });
    expect(prisma.user.update).toHaveBeenCalledWith({ where: { id: 1n }, data: { name: 'New', level: 5, isOnline: false, bio: null } });
  });

  it('converts and validates field values', () => {
    expect(toFieldValue({ name: 'xp', type: 'BigInt', kind: 'scalar', isRequired: true }, '12')).toBe(12n);
    expect(() => toFieldValue({ name: 'level', type: 'Int', kind: 'scalar', isRequired: true }, '1.5')).toThrow();
    expect(() => toFieldValue({ name: 'displayId', type: 'String', kind: 'scalar', isRequired: true }, '')).toThrow();
  });
});
