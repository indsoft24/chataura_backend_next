'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { useAdminAuth } from '@/hooks/useAdminAuth';
import { Avatar, SearchBox, errorText } from '@/components/admin-ui';

type Thing = { id: number; name: string | null; days: number | null; forever?: boolean; image_url: string | null };

type Item = {
  id: string;
  category: string;
  type: string;
  title: string;
  subtitle: string | null;
  coins: number;
  gems: number;
  xp: number;
  frame: Thing | null;
  entry_bar: Thing | null;
  cash_paise: number;
  created_at: string;
};

type Totals = { coins: number; gems: number; xp: number; frames: number; entry_bars?: number; cash_paise?: number };
type CatTotals = Totals & { count: number };
type Summary = { today: Totals; month: Totals; all: Totals; categories: Record<string, CatTotals> };

type EarnUser = {
  id: number;
  display_id: string;
  name: string | null;
  email: string | null;
  avatar_url: string | null;
  coin_balance: number;
  gems: number;
};

type Page = { user: EarnUser; items: Item[]; next_cursor: string | null; summary: Summary | null };

type FoundUser = { id: number; display_name?: string | null; email?: string | null; avatar_url?: string | null };

const CATEGORIES: { key: string; label: string; tone: string }[] = [
  { key: '', label: 'All', tone: '' },
  { key: 'rooms', label: 'Rooms', tone: 'indigo' },
  { key: 'rocket', label: 'Rocket', tone: 'orange' },
  { key: 'bonuses', label: 'Bonuses', tone: 'pink' },
  { key: 'games', label: 'Games', tone: 'green' },
  { key: 'referrals', label: 'Referrals', tone: 'sky' },
  { key: 'recharge', label: 'Recharge gifts', tone: 'amber' },
  { key: 'cash', label: 'Cash card', tone: 'emerald' },
];
const CAT = Object.fromEntries(CATEGORIES.map((c) => [c.key, c]));

// Exact numbers only: admin must see the real amount of every single credit, never 1.2M-style rounding.
const n = (v: number) => v.toLocaleString('en-IN');
const rupees = (paise: number) =>
  '₹' + (paise / 100).toLocaleString('en-IN', { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 });
const when = (iso: string) =>
  new Date(iso).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

function thingText(t: Thing, kind: string) {
  const name = t.name || kind;
  if (t.forever) return `${kind}: ${name} · forever`;
  if (t.days) return `${kind}: ${name} · ${t.days} day${t.days === 1 ? '' : 's'}`;
  return `${kind}: ${name}`;
}

function totalsLine(t: Totals) {
  const parts: string[] = [];
  if (t.cash_paise) parts.push(`${rupees(t.cash_paise)} cash`);
  if (t.gems) parts.push(`${n(t.gems)} gems`);
  if (t.xp) parts.push(`${n(t.xp)} XP`);
  if (t.frames) parts.push(`${n(t.frames)} frame${t.frames === 1 ? '' : 's'}`);
  if (t.entry_bars) parts.push(`${n(t.entry_bars)} entry bar${t.entry_bars === 1 ? '' : 's'}`);
  return parts.length ? parts.join(' · ') : 'no gems / cash / items';
}

export default function UserEarningsPage() {
  const { token } = useAdminAuth();
  const [userId, setUserId] = useState<number | null>(null);
  const [q, setQ] = useState('');
  const [found, setFound] = useState<FoundUser[]>([]);
  const [searching, setSearching] = useState(false);
  const [category, setCategory] = useState('');
  const [user, setUser] = useState<EarnUser | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const sentinel = useRef<HTMLDivElement | null>(null);

  // ?user=<id> from the Users page.
  useEffect(() => {
    const id = Number(new URLSearchParams(window.location.search).get('user'));
    if (id > 0) setUserId(id);
  }, []);

  // User search (same endpoint as the Users page).
  useEffect(() => {
    if (!token) return;
    const term = q.trim();
    if (!term) {
      setFound([]);
      return;
    }
    const t = setTimeout(async () => {
      setSearching(true);
      try {
        const r = await api<{ data?: { users: FoundUser[] } }>(
          `/admin/users?${new URLSearchParams({ q: term, limit: '8', page: '1' })}`,
          token,
        );
        setFound(r.data?.users ?? []);
      } catch {
        setFound([]);
      } finally {
        setSearching(false);
      }
    }, 350);
    return () => clearTimeout(t);
  }, [q, token]);

  const fetchPage = useCallback(
    async (after: string | null) => {
      if (!token || !userId) return;
      const my = ++seq.current;
      setLoading(true);
      setError(null);
      try {
        const qs = new URLSearchParams();
        if (after) qs.set('cursor', after);
        if (category) qs.set('category', category);
        const r = await api<{ data?: Page }>(`/admin/users/${userId}/earnings?${qs}`, token);
        if (my !== seq.current || !r.data) return;
        const page = r.data;
        setUser(page.user);
        if (page.summary) setSummary(page.summary);
        setItems((old) => (after ? [...old, ...page.items] : page.items));
        setCursor(page.next_cursor);
      } catch (e) {
        if (my === seq.current) setError(errorText(e, 'Failed to load earnings'));
      } finally {
        if (my === seq.current) setLoading(false);
      }
    },
    [token, userId, category],
  );

  // First page whenever the user or filter changes.
  useEffect(() => {
    setItems([]);
    setCursor(null);
    void fetchPage(null);
  }, [fetchPage]);

  // Infinite scroll: next page when the bottom marker comes into view.
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !cursor || loading || error) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) void fetchPage(cursor);
    }, { rootMargin: '400px' });
    io.observe(el);
    return () => io.disconnect();
  }, [cursor, loading, error, fetchPage]);

  function choose(id: number) {
    setUserId(id);
    setCategory('');
    setUser(null);
    setSummary(null);
    setQ('');
    setFound([]);
    window.history.replaceState(null, '', `?user=${id}`);
  }

  return (
    <main className="cp-page">
      <style dangerouslySetInnerHTML={{ __html: PAGE_STYLES }} />

      <div className="cp-header">
        <div>
          <h1>User Earnings</h1>
          <p>
            Every coin, gem, XP, cash and item a user got from rooms, rockets, bonuses, games, invites, recharge gifts and
            the cash card — one row per credit, exactly as it was paid, with the time (IST). Nothing is grouped or rounded.
          </p>
        </div>
      </div>

      <div className="cp-card ue-search">
        <div className="cp-toolbar">
          <SearchBox value={q} onChange={setQ} placeholder="Find a user by ID, name or email" />
          {searching && <span className="cp-sub">Searching…</span>}
        </div>
        {found.length > 0 && (
          <div className="ue-found">
            {found.map((u) => (
              <button key={u.id} type="button" className="ue-found-row" onClick={() => choose(u.id)}>
                <Avatar name={u.display_name} url={u.avatar_url} size={28} />
                <span style={{ minWidth: 0 }}>
                  <span className="cp-name">{u.display_name || u.email || `User #${u.id}`}</span>
                  <span className="cp-sub">#{u.id}{u.email ? ` · ${u.email}` : ''}</span>
                </span>
              </button>
            ))}
          </div>
        )}
      </div>

      {!userId ? (
        <div className="cp-card ue-empty">Search a user above, or open “Earnings history” from the Users page.</div>
      ) : (
        <>
          {user && (
            <div className="cp-card ue-who">
              <div className="cp-user">
                <Avatar name={user.name} url={user.avatar_url} />
                <div>
                  <div className="cp-name">{user.name || user.email || `User #${user.id}`}</div>
                  <div className="cp-sub">
                    #{user.id} · ID {user.display_id}
                    {user.email ? ` · ${user.email}` : ''} · balance now 🪙 {n(user.coin_balance)} · 💎 {n(user.gems)}
                  </div>
                </div>
              </div>
            </div>
          )}

          {summary && (
            <div className="cp-kpis">
              {([['Today', summary.today], ['This month', summary.month], ['All time', summary.all]] as const).map(([label, t]) => (
                <div className="cp-kpi" key={label}>
                  <div className="cp-kpi-label">{label} (IST)</div>
                  <div className="cp-kpi-value">🪙 {n(t.coins)}</div>
                  <div className="cp-kpi-sub">{totalsLine(t)}</div>
                </div>
              ))}
            </div>
          )}

          <div className="cp-card">
            <div className="cp-toolbar">
              <div className="cp-chips">
                {CATEGORIES.map((c) => {
                  const count = c.key ? summary?.categories?.[c.key]?.count : undefined;
                  return (
                    <button
                      key={c.key}
                      type="button"
                      className={`cp-chip ${category === c.key ? 'is-active' : ''}`}
                      onClick={() => setCategory(c.key)}
                    >
                      {c.label}
                      {count ? ` · ${n(count)}` : ''}
                    </button>
                  );
                })}
              </div>
              <button type="button" className="cp-btn cp-btn-ghost cp-btn-lg" onClick={() => void fetchPage(null)}>
                Refresh
              </button>
            </div>

            <div className="cp-table-wrap">
              <table className="cp-table is-stack">
                <thead>
                  <tr>
                    <th className="cp-th">When (IST)</th>
                    <th className="cp-th">Source</th>
                    <th className="cp-th">What for</th>
                    <th className="cp-th cp-num">Coins</th>
                    <th className="cp-th cp-num">Gems</th>
                    <th className="cp-th cp-num">XP</th>
                    <th className="cp-th cp-num">Cash</th>
                    <th className="cp-th">Items</th>
                    <th className="cp-th">Ref</th>
                  </tr>
                </thead>
                <tbody>
                  {items.length === 0 ? (
                    <tr>
                      <td className="cp-td ue-empty" colSpan={9}>
                        {loading ? 'Loading…' : error ? '' : 'No earnings found'}
                      </td>
                    </tr>
                  ) : (
                    items.map((it) => {
                      const c = CAT[it.category] ?? CAT.bonuses;
                      return (
                        <tr key={it.id} className="cp-row">
                          <td className="cp-td cp-nowrap" data-label="When">{when(it.created_at)}</td>
                          <td className="cp-td" data-label="Source">
                            <span className={`ue-tag ue-${c.tone}`}>{c.label}</span>
                          </td>
                          <td className="cp-td" data-label="What for">
                            <div className="cp-name">{it.title}</div>
                            {it.subtitle && <div className="cp-sub">{it.subtitle}</div>}
                          </td>
                          <td className="cp-td cp-num ue-in" data-label="Coins">{it.coins ? `+${n(it.coins)}` : '—'}</td>
                          <td className="cp-td cp-num" data-label="Gems">{it.gems ? `+${n(it.gems)}` : '—'}</td>
                          <td className="cp-td cp-num" data-label="XP">{it.xp ? `+${n(it.xp)}` : '—'}</td>
                          <td className="cp-td cp-num ue-in" data-label="Cash">{it.cash_paise ? `+${rupees(it.cash_paise)}` : '—'}</td>
                          <td className="cp-td" data-label="Items">
                            {it.frame && <div className="ue-thing">{thingText(it.frame, 'Frame')}</div>}
                            {it.entry_bar && <div className="ue-thing">{thingText(it.entry_bar, 'Entry bar')}</div>}
                            {!it.frame && !it.entry_bar && '—'}
                          </td>
                          <td className="cp-td cp-sub cp-nowrap" data-label="Ref" title={it.type}>{it.id}</td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            {error && (
              <div className="cp-alert" style={{ margin: '12px 20px' }}>
                {error}{' '}
                <button type="button" className="cp-btn cp-btn-ghost" onClick={() => void fetchPage(items.length ? cursor : null)}>
                  Retry
                </button>
              </div>
            )}
            <div ref={sentinel} className="ue-more">
              {cursor && !error && (
                <button type="button" className="cp-btn cp-btn-ghost" disabled={loading} onClick={() => void fetchPage(cursor)}>
                  {loading ? 'Loading…' : 'Load more'}
                </button>
              )}
              {!cursor && items.length > 0 && <span className="cp-sub">End of history · {n(items.length)} rows shown</span>}
            </div>
          </div>
        </>
      )}
    </main>
  );
}

const PAGE_STYLES = `
.ue-search { margin-bottom: 16px; }
.ue-found { display: grid; gap: 2px; padding: 0 12px 12px; }
.cp-page .ue-found-row { display: flex; align-items: center; gap: 10px; padding: 8px; background: #fff; border: 1px solid transparent; border-radius: 9px; text-align: left; width: 100%; cursor: pointer; color: inherit; font-weight: 400; }
.cp-page .ue-found-row:hover { background: #f3f4f6; }
.ue-found-row .cp-name, .ue-found-row .cp-sub { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ue-who { padding: 14px 18px; margin-bottom: 16px; }
.ue-empty { text-align: center; color: #9ca3af; padding: 32px; }
.ue-more { display: flex; justify-content: center; padding: 14px; min-height: 20px; }
.ue-in { color: #059669; font-weight: 600; }
.ue-thing { font-size: 0.8rem; color: #374151; white-space: nowrap; }
.ue-tag { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.72rem; font-weight: 600; white-space: nowrap; background: #f1f5f9; color: #334155; }
.ue-indigo { background: #eef2ff; color: #4338ca; }
.ue-orange { background: #fff7ed; color: #c2410c; }
.ue-pink { background: #fdf2f8; color: #be185d; }
.ue-green { background: #ecfdf5; color: #047857; }
.ue-sky { background: #f0f9ff; color: #0369a1; }
.ue-amber { background: #fffbeb; color: #b45309; }
.ue-emerald { background: #d1fae5; color: #065f46; }
`;
