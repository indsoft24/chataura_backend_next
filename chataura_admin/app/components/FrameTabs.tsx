'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

const TABS = [
  { href: '/frames', label: 'All frames (shop)' },
  { href: '/private-frames', label: 'Give a private frame' },
  { href: '/role-frames', label: 'Staff & seller frames' },
];

/** The three frame pages act as one page with tabs. */
export function FrameTabs() {
  const path = usePathname();
  return (
    <div className="cp-tabs" role="tablist" style={{ marginBottom: 16 }}>
      {TABS.map((t) => (
        <Link key={t.href} href={t.href} role="tab" aria-selected={path === t.href} className={`cp-tab ${path === t.href ? 'is-active' : ''}`}>
          {t.label}
        </Link>
      ))}
    </div>
  );
}
