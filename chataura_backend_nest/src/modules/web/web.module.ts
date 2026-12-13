import { Module } from '@nestjs/common';
import { WebController } from './web.controller';
import { AppVersionController } from './app-version.controller';
import { DevUserEditorController } from './dev-user-editor.controller';

@Module({
  controllers: [WebController, AppVersionController, DevUserEditorController],
})
export class WebModule {}
