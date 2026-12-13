import {
  Body, Controller, Get, Headers, Logger, NotFoundException, Param, Patch, Query, Res,
  BadRequestException, UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle, seconds } from '@nestjs/throttler';
import { Prisma } from '@prisma/client';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyReply } from 'fastify';
import { Public } from '../../common/decorators/public.decorator';
import { PrismaService } from '../../common/prisma/prisma.service';
import { DEV_USER_EDITOR_HTML } from './templates/dev-user-editor.template';

/** Coins / money move only through LedgerService; ids, hashes and timestamps are not hand-edited. */
export const LOCKED_FIELDS = new Set([
  'id', 'password', 'walletBalance', 'totalEarnedCoins', 'referralBalance', 'gems',
  'inrEarningsBalance', 'usdEarningsBalance', 'currentSessionId', 'createdAt', 'updatedAt',
]);

const userFields = () =>
  Prisma.dmmf.datamodel.models.find((m) => m.name === 'User')!.fields.filter((f) => f.kind === 'scalar' || f.kind === 'enum');

function same(a: string, b: string): boolean {
  const h = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(h(a), h(b));
}

/** Turns the page's string input into the value Prisma expects for this field. */
export function toFieldValue(f: { name: string; type: string; kind: string; isRequired: boolean }, raw: unknown): unknown {
  const s = raw === null || raw === undefined ? '' : String(raw).trim();
  if (s === '') {
    if (f.isRequired) throw new BadRequestException(`${f.name} cannot be empty`);
    return null;
  }
  if (f.kind === 'enum') return s;
  switch (f.type) {
    case 'Int': {
      if (!/^-?\d+$/.test(s)) throw new BadRequestException(`${f.name} must be a whole number`);
      return Number(s);
    }
    case 'BigInt': {
      if (!/^-?\d+$/.test(s)) throw new BadRequestException(`${f.name} must be a whole number`);
      return BigInt(s);
    }
    case 'Boolean': {
      if (s !== 'true' && s !== 'false') throw new BadRequestException(`${f.name} must be true or false`);
      return s === 'true';
    }
    case 'DateTime': {
      const d = new Date(s);
      if (isNaN(d.getTime())) throw new BadRequestException(`${f.name} is not a valid date`);
      return d;
    }
    default:
      return s;
  }
}

/**
 * Developer-only user editor: https://<host>/api/v2/dev/<DEV_EDITOR_KEY>, then DEV_EDITOR_PASSWORD.
 * Both live only in the server env (not the DB, not the admin panel). Missing or short env = the page does not exist.
 */
@Public()
@Throttle({ default: { limit: 60, ttl: seconds(60) } })
@Controller('dev/:key')
export class DevUserEditorController {
  private readonly log = new Logger('DevUserEditor');

  constructor(private readonly prisma: PrismaService, private readonly config: ConfigService) {}

  private checkKey(key: string) {
    const real = this.config.get<string>('DEV_EDITOR_KEY') ?? '';
    const pass = this.config.get<string>('DEV_EDITOR_PASSWORD') ?? '';
    if (real.length < 32 || pass.length < 12 || !same(key, real)) throw new NotFoundException();
  }

  private check(key: string, pass: string | undefined) {
    this.checkKey(key);
    if (!same(pass ?? '', this.config.get<string>('DEV_EDITOR_PASSWORD')!)) throw new UnauthorizedException('Wrong password');
  }

  @Get()
  page(@Param('key') key: string, @Res() res: FastifyReply) {
    this.checkKey(key);
    res
      .header('Cache-Control', 'no-store')
      .header('X-Robots-Tag', 'noindex, nofollow')
      .type('text/html; charset=utf-8')
      .send(DEV_USER_EDITOR_HTML);
  }

  @Get('users')
  async search(@Param('key') key: string, @Headers('x-dev-pass') pass: string, @Query('q') q = '') {
    this.check(key, pass);
    const s = q.trim();
    if (!s) return [];
    const or: Prisma.UserWhereInput[] = [
      { email: { contains: s, mode: 'insensitive' } },
      { name: { contains: s, mode: 'insensitive' } },
      { displayName: { contains: s, mode: 'insensitive' } },
      { displayId: s },
      { phone: { contains: s } },
    ];
    if (/^\d{1,18}$/.test(s)) or.push({ id: BigInt(s) });
    return this.prisma.user.findMany({
      where: { OR: or },
      select: { id: true, displayId: true, name: true, email: true, avatarUrl: true },
      take: 30,
      orderBy: { id: 'asc' },
    });
  }

  @Get('users/:id')
  async get(@Param('key') key: string, @Headers('x-dev-pass') pass: string, @Param('id') id: string) {
    this.check(key, pass);
    if (!/^\d{1,18}$/.test(id)) throw new BadRequestException('Bad id');
    const omit = { password: true } as const;
    const user = await this.prisma.user.findUnique({ where: { id: BigInt(id) }, omit });
    if (!user) throw new NotFoundException('User not found');
    const enums = Object.fromEntries(Prisma.dmmf.datamodel.enums.map((e) => [e.name, e.values.map((v) => v.name)]));
    const fields = userFields()
      .filter((f) => f.name !== 'password')
      .map((f) => ({
        name: f.name,
        type: f.type,
        required: f.isRequired,
        locked: LOCKED_FIELDS.has(f.name),
        options: f.kind === 'enum' ? enums[f.type] : undefined,
        value: (user as Record<string, unknown>)[f.name] instanceof Date
          ? ((user as Record<string, unknown>)[f.name] as Date).toISOString()
          : (user as Record<string, unknown>)[f.name]?.toString() ?? null,
      }));
    return { fields };
  }

  @Patch('users/:id')
  async update(
    @Param('key') key: string,
    @Headers('x-dev-pass') pass: string,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ) {
    this.check(key, pass);
    if (!/^\d{1,18}$/.test(id)) throw new BadRequestException('Bad id');
    const byName = new Map(userFields().map((f) => [f.name, f]));
    const data: Record<string, unknown> = {};
    for (const [name, raw] of Object.entries(body ?? {})) {
      const f = byName.get(name);
      if (!f) throw new BadRequestException(`Unknown field ${name}`);
      if (LOCKED_FIELDS.has(name)) throw new BadRequestException(`${name} cannot be edited here`);
      data[name] = toFieldValue(f, raw);
    }
    if (!Object.keys(data).length) throw new BadRequestException('Nothing to save');
    const before = await this.prisma.user.findUnique({
      where: { id: BigInt(id) },
      select: Object.fromEntries(Object.keys(data).map((k) => [k, true])),
    });
    if (!before) throw new NotFoundException('User not found');
    try {
      await this.prisma.user.update({ where: { id: BigInt(id) }, data });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError) throw new BadRequestException(`${e.code}: ${e.message.split('\n').pop()}`);
      throw e;
    }
    // shortcut: audit goes to the API container log (docker logs chataura_api | grep DevUserEditor); add a table if it must be kept long-term.
    this.log.warn(`user ${id} edited: ${JSON.stringify({ before, after: data }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
    return { saved: Object.keys(data) };
  }
}
