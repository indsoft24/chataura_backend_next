'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { DEEP_LINKS, FEATURE_SWITCHES, SETTINGS_PAGES } from '@/lib/settings-pages';
import { AdminTier, PANEL, TIER_LABEL, canSeePage, panelAccepts, readTier } from '@/lib/tier';

// keywords: extra words the search box matches, for settings that live inside a bigger page.
type MenuItem = { name: string; href: string; keywords?: string };

const MENU_GROUPS: { title: string; items: MenuItem[] }[] = [
  {
    title: 'HOME',
    items: [
      { name: 'Dashboard', href: '/' },
      { name: 'Feature switches', href: '/feature-switches', keywords: 'on off enable disable turn' },
    ],
  },
  {
    title: 'USERS & STAFF',
    items: [
      { name: 'Users', href: '/users', keywords: 'ban suspend coins wallet profile' },
      { name: 'Star Accounts', href: '/star-accounts' },
      { name: 'Staff', href: '/staff', keywords: 'ceo manager admin badge personal commission' },
      { name: 'Staff Approvals', href: '/approvals' },
      { name: 'Coin Sellers', href: '/coin-sellers', keywords: 'offline recharge message template' },
      { name: 'Seller History', href: '/coin-sellers/history' },
    ],
  },
  {
    title: 'MONEY',
    items: [
      { name: 'Coin Packages', href: '/packages', keywords: 'recharge price razorpay buy coins' },
      { name: 'Transactions', href: '/transactions', keywords: 'payments ledger refund' },
      { name: 'User Earnings', href: '/user-earnings', keywords: 'reward history income earned coins cash user' },
      { name: 'Withdrawals', href: '/withdrawals', keywords: 'cash out payout' },
      { name: 'Rates & Commissions', href: '/rates', keywords: 'fee percent exchange' },
    ],
  },
  {
    title: 'REWARDS',
    items: [
      { name: 'Daily Streak, Referral & Ads', href: '/daily-rewards', keywords: 'invite admob bonus' },
      { name: 'Room Reward Levels', href: '/room-rewards', keywords: 'presence minutes' },
      { name: 'Rocket', href: '/rockit', keywords: 'rocket levels launch' },
      { name: 'Lucky Spin & XP', href: '/party-bonuses', keywords: 'spin bet xp party bonus' },
      { name: 'Gold Mine', href: '/gold-mine', keywords: 'draw prize plan' },
      { name: 'Recharge Rewards', href: '/recharge-rewards', keywords: 'first recharge bonus frame vehicle' },
      { name: 'Level Rewards', href: '/level-rewards', keywords: 'xp level reward coins frame entry bar' },
      { name: 'Recharge Levels', href: '/recharge-levels', keywords: 'recharge level badge total' },
      { name: 'In-app Popups', href: '/popups', keywords: 'popup offer promotion sale low balance' },
      { name: 'Cash Card', href: '/cash-card', keywords: 'referral cash seller invite money' },
    ],
  },
  {
    title: 'SVIP',
    items: [
      { name: 'SVIP', href: '/svip', keywords: 'price maintenance grace renew recharge daily coins promo seller' },
      { name: 'SVIP 3 review', href: '/svip-review' },
    ],
  },
  {
    title: 'GAMES',
    items: [
      { name: 'Lucky Fruit', href: '/lucky-fruit', keywords: 'chips odds chest' },
      { name: '3 Patti Showdown', href: '/teen-patti', keywords: 'teen patti cards chips edge' },
      { name: 'Sky Rocket', href: '/sky-rocket', keywords: 'aviator crash rocket plane chips edge' },
      { name: 'Lucky Slots', href: '/slot', keywords: 'rtp bet' },
      { name: 'Battle', href: '/battle', keywords: 'pk winner' },
      { name: 'Musical Chair', href: '/musical-chair' },
      { name: 'Lucky Bag', href: '/lucky-bag', keywords: 'red packet coins' },
    ],
  },
  {
    title: 'SHOP & LOOKS',
    items: [
      { name: 'Gifts', href: '/gifts', keywords: 'lucky animation price' },
      { name: 'Stickers', href: '/stickers', keywords: 'emoji' },
      { name: 'Frames', href: '/frames', keywords: 'avatar private role' },
      { name: 'Entry Bars', href: '/entry-bars', keywords: 'entrance banner' },
      { name: 'Room Themes', href: '/room-themes', keywords: 'background' },
      { name: 'App Themes', href: '/app-themes', keywords: 'festival christmas look' },
      { name: 'Banners', href: '/banners', keywords: 'home slider' },
      { name: 'User Levels', href: '/levels', keywords: 'xp level' },
      { name: 'Relationships', href: '/relationships', keywords: 'cp couple' },
    ],
  },
  {
    title: 'ROOMS & APP',
    items: [
      { name: 'Rooms', href: '/rooms' },
      { name: 'Room Analytics', href: '/party-room-analytics' },
      { name: 'Room settings', href: '/room-settings', keywords: 'video camera timeout gift animation banner' },
      { name: 'App update', href: '/app-update', keywords: 'version play store force' },
      { name: 'Countries', href: '/countries', keywords: 'flag' },
    ],
  },
  {
    title: 'SAFETY',
    items: [
      { name: 'User reports', href: '/user-reports' },
      { name: 'Reports', href: '/reports' },
      { name: 'Banned devices', href: '/banned-devices', keywords: 'ban phone' },
      { name: 'Test phones', href: '/test-phones' },
      { name: 'User location report', href: '/user-location-compliance' },
      { name: 'Posts', href: '/posts' },
      { name: 'Reels', href: '/reels' },
    ],
  },
];

/** Every single setting, so the search box finds "gift commission" and not only page names. */
const SETTING_INDEX = [
  ...SETTINGS_PAGES.flatMap((p) =>
    p.groups.flatMap((g) =>
      g.items.flatMap((it) =>
        it.kind === 'note'
          ? []
          : [{ name: it.label, page: p.title, href: `${p.href}#${it.key}`, path: p.href, superOnly: !!g.superOnly, text: `${g.title ?? ''} ${it.label} ${it.hint ?? ''}` }],
      ),
    ),
  ),
  ...FEATURE_SWITCHES.flatMap((g) =>
    g.items.map((it) => ({ name: it.name, page: 'Feature switches', href: `/feature-switches#${it.key}`, path: '/feature-switches', superOnly: false, text: `${it.name} ${it.what} on off` })),
  ),
  ...DEEP_LINKS.map((d) => ({ ...d, path: d.href.split('#')[0], superOnly: false, text: `${d.name} ${d.text}` })),
];

export function Sidebar() {
  const pathname = usePathname();
  const router = useRouter();
  const [tier, setTier] = useState<AdminTier | null>(null);
  useEffect(() => {
    const t = readTier();
    // Both panels share the browser's storage; a session for the other panel goes back to this login.
    // UI only — the API enforces every tier on its own.
    if (!panelAccepts(t)) {
      router.replace('/login');
      return;
    }
    setTier(t);
  }, [router]);

  // Default to the lowest tier until known, so a staff member never flashes gated pages.
  const effTier: AdminTier = tier ?? 'admin';
  const [query, setQuery] = useState('');
  const term = query.trim().toLowerCase();
  const groups = MENU_GROUPS.map((g) => ({
    ...g,
    items: g.items.filter((it) => canSeePage(effTier, it.href) && (!term || `${it.name} ${it.keywords ?? ''}`.toLowerCase().includes(term))),
  })).filter((g) => g.items.length > 0);
  // Words must all appear, in any order: "gift commission" finds "Gift commission (platform keeps)".
  const words = term.split(/\s+/).filter(Boolean);
  const settingHits = words.length
    ? SETTING_INDEX.filter(
        (s) => canSeePage(effTier, s.path) && (!s.superOnly || effTier === 'superadmin') && words.every((w) => s.text.toLowerCase().includes(w)),
      ).slice(0, 12)
    : [];

  // Mobile drawer: closes on navigation and Escape.
  const [open, setOpen] = useState(false);
  useEffect(() => {
    setOpen(false);
    setQuery('');
  }, [pathname]);
  useEffect(() => {
    if (open) document.querySelector('.sb-link.is-active')?.scrollIntoView({ block: 'center' });
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const title = PANEL === 'staff' ? 'ChatAura Staff' : 'ChatAura Admin';
  const current = MENU_GROUPS.flatMap((g) => g.items).find((it) => it.href === pathname);

  return (
    <>
      <header className="sb-topbar">
        <button
          type="button"
          className="sb-burger"
          aria-label="Open menu"
          aria-expanded={open}
          aria-controls="sb-drawer"
          onClick={() => setOpen(true)}
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden><path d="M4 7h16M4 12h16M4 17h16" /></svg>
        </button>
        <div className="sb-topbar-title">
          <strong>{current?.name ?? title}</strong>
          {current ? <small>{title}</small> : null}
        </div>
      </header>
      <div className={`sb-backdrop ${open ? 'is-open' : ''}`} onClick={() => setOpen(false)} aria-hidden />

      <aside id="sb-drawer" className={`sb ${open ? 'is-open' : ''}`}>
        <div className="sb-head">
          <div>
            <h2>{title}</h2>
            <p>{tier ? TIER_LABEL[tier] : ''}</p>
          </div>
          <button type="button" className="sb-close" aria-label="Close menu" onClick={() => setOpen(false)}>×</button>
        </div>

        <div className="sb-find">
          <input
            type="search"
            placeholder="Find a page or setting…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              const first = groups[0]?.items[0] ?? settingHits[0];
              if (e.key === 'Enter' && first) router.push(first.href);
            }}
            aria-label="Find a page or setting"
          />
        </div>

        <nav className="sb-nav">
          {groups.length === 0 && settingHits.length === 0 && <p className="sb-empty">Nothing matches &ldquo;{query}&rdquo;</p>}
          {groups.map((group, idx) => (
            <div key={idx}>
              {group.title && <h3 className="sb-group">{group.title}</h3>}
              <div className="sb-items">
                {group.items.map((item) => (
                  <Link
                    key={item.name}
                    href={item.href}
                    className={`sb-link ${pathname === item.href ? 'is-active' : ''}`}
                    aria-current={pathname === item.href ? 'page' : undefined}
                  >
                    {item.name}
                  </Link>
                ))}
              </div>
            </div>
          ))}
          {settingHits.length > 0 && (
            <div>
              <h3 className="sb-group">SETTINGS</h3>
              <div className="sb-items">
                {settingHits.map((h) => (
                  <Link key={h.href} href={h.href} className="sb-link">
                    {h.name}
                    <small style={{ display: 'block', opacity: 0.6, fontSize: '0.72rem' }}>in {h.page}</small>
                  </Link>
                ))}
              </div>
            </div>
          )}
        </nav>
        <div className="sb-foot">
          <button
            type="button"
            className="sb-logout"
            onClick={() => {
              localStorage.removeItem('ca_admin_token');
              localStorage.removeItem('ca_admin_tier');
              document.cookie = 'ca_admin_token=; path=/; max-age=0; SameSite=Lax';
              router.push('/login');
            }}
          >
            Logout
          </button>
        </div>
      </aside>
    </>
  );
}
