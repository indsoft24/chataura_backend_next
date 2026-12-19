import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { cleanAssets, pickLiveTheme, THEME_SLOTS } from './app-theme.rules';

const CACHE_MS = 60_000;
type Live = ReturnType<typeof pickLiveTheme>;

const bad = (message: string) =>
  new BadRequestException({ success: false, error: { code: 'VALIDATION_ERROR', message } });

function dateOrNull(v: unknown, field: string): Date | null {
  if (v === null || v === '') return null;
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw bad(`${field} is not a valid date.`);
  return d;
}

@Injectable()
export class AppThemeService {
  private cache: { at: number; theme: Live } | null = null;

  constructor(private readonly prisma: PrismaService) {}

  /** Every phone asks on app start: served from memory for a minute so it costs no DB work. */
  async live(): Promise<Live> {
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache.theme;
    const [setting, rows] = await Promise.all([
      this.prisma.adminSetting.findUnique({ where: { id: 1 }, select: { extraSettings: true } }),
      this.prisma.appTheme.findMany({ where: { isActive: true } }),
    ]);
    const enabled = (setting?.extraSettings as Record<string, unknown> | null)?.themes_enabled === true;
    const theme = pickLiveTheme(rows, new Date(), enabled);
    this.cache = { at: Date.now(), theme };
    return theme;
  }

  async list() {
    const rows = await this.prisma.appTheme.findMany({ orderBy: [{ priority: 'desc' }, { id: 'asc' }] });
    return { slots: THEME_SLOTS, themes: rows.map((r) => this.view(r)) };
  }

  async create(body: Record<string, unknown>) {
    const key = String(body.key ?? '').trim().toLowerCase();
    if (!/^[a-z0-9_]{2,32}$/.test(key)) throw bad('Key: 2-32 letters, numbers or _.');
    if (await this.prisma.appTheme.findUnique({ where: { key } })) throw bad('A theme with this key already exists.');
    const row = await this.prisma.appTheme.create({ data: { key, name: key, ...this.data(body) } });
    this.cache = null;
    return this.view(row);
  }

  async update(id: bigint, body: Record<string, unknown>) {
    if (!(await this.prisma.appTheme.findUnique({ where: { id } }))) throw new NotFoundException('Theme not found');
    const row = await this.prisma.appTheme.update({ where: { id }, data: this.data(body) });
    this.cache = null;
    return this.view(row);
  }

  async remove(id: bigint) {
    await this.prisma.appTheme.delete({ where: { id } }).catch(() => {
      throw new NotFoundException('Theme not found');
    });
    this.cache = null;
    return { message: 'Deleted' };
  }

  private data(b: Record<string, unknown>) {
    const d: Record<string, unknown> = {};
    if (b.name !== undefined) {
      const name = String(b.name).trim();
      if (!name || name.length > 64) throw bad('Name: 1-64 characters.');
      d.name = name;
    }
    if (b.is_active !== undefined) d.isActive = b.is_active === true;
    if (b.starts_at !== undefined) d.startsAt = dateOrNull(b.starts_at, 'Start');
    if (b.ends_at !== undefined) d.endsAt = dateOrNull(b.ends_at, 'End');
    if (b.priority !== undefined) {
      const p = Number(b.priority);
      if (!Number.isInteger(p) || Math.abs(p) > 1000) throw bad('Priority: a whole number.');
      d.priority = p;
    }
    if (b.assets !== undefined) d.assets = cleanAssets(b.assets);
    if (d.startsAt && d.endsAt && (d.endsAt as Date) <= (d.startsAt as Date)) throw bad('End must be after start.');
    return d;
  }

  private view(r: { id: bigint; key: string; name: string; isActive: boolean; startsAt: Date | null; endsAt: Date | null; priority: number; assets: unknown; updatedAt: Date }) {
    return {
      id: Number(r.id), key: r.key, name: r.name, is_active: r.isActive,
      starts_at: r.startsAt?.toISOString() ?? null, ends_at: r.endsAt?.toISOString() ?? null,
      priority: r.priority, assets: cleanAssets(r.assets), updated_at: r.updatedAt.toISOString(),
    };
  }
}
