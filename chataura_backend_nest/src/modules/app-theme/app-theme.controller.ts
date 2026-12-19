import { BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post } from '@nestjs/common';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { MinTier } from '../../common/decorators/min-tier.decorator';
import { AppThemeService } from './app-theme.service';

const idOf = (raw: string) => {
  if (!/^\d{1,18}$/.test(String(raw ?? ''))) {
    throw new BadRequestException({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid id.' } });
  }
  return BigInt(raw);
};

/** The live festival look; `theme: null` means the normal look. Public so it works before login too. */
@Controller('app')
export class AppThemeController {
  constructor(private readonly themes: AppThemeService) {}

  @Public()
  @Get('theme')
  async theme() {
    return { theme: await this.themes.live() };
  }
}

@Roles('admin')
@MinTier('manager')
@Controller('admin/app-themes')
export class AdminAppThemeController {
  constructor(private readonly themes: AppThemeService) {}

  @Get()
  list() {
    return this.themes.list();
  }

  @Post()
  create(@Body() body: Record<string, unknown>) {
    return this.themes.create(body ?? {});
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.themes.update(idOf(id), body ?? {});
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.themes.remove(idOf(id));
  }
}
