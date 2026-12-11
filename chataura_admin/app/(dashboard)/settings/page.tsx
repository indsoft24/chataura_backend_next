import { redirect } from 'next/navigation';

// The old settings tabs were split into their own pages; switches are on Feature switches.
export default function Page() {
  redirect('/feature-switches');
}
