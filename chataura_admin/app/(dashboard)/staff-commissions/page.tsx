import { redirect } from 'next/navigation';

// Moved: everything here now lives on Rates & Commissions.
export default function Page() {
  redirect('/rates');
}
