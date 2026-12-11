'use client';

import { SettingsForm } from '@/app/components/SettingsForm';
import { RATES_PAGE } from '@/lib/settings-pages';

export default function Page() {
  return <SettingsForm page={RATES_PAGE} />;
}
