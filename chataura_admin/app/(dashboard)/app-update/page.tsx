'use client';

import { SettingsForm } from '@/app/components/SettingsForm';
import { APP_UPDATE_PAGE } from '@/lib/settings-pages';

export default function Page() {
  return <SettingsForm page={APP_UPDATE_PAGE} />;
}
