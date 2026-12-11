'use client';

import { SettingsForm } from '@/app/components/SettingsForm';
import { ROOM_SETTINGS_PAGE } from '@/lib/settings-pages';

export default function Page() {
  return <SettingsForm page={ROOM_SETTINGS_PAGE} />;
}
