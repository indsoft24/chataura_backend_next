'use client';

import { SettingsForm } from '@/app/components/SettingsForm';
import { DAILY_REWARDS_PAGE } from '@/lib/settings-pages';

export default function Page() {
  return <SettingsForm page={DAILY_REWARDS_PAGE} />;
}
