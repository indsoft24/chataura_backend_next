'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '@/lib/api';
import { useAdminAuth } from '@/hooks/useAdminAuth';
import { Avatar, SearchBox, errorText } from '@/components/admin-ui';

type SellerAccount = {
  id: number;
  display_id: string;
  name: string | null;
  avatar_url: string | null;
  coin_balance: number;
  active: boolean;
};

type Money = { currency: string; amount: number };

type HistoryItem = {
  id: number;
  kind: 'purchase' | 'admin_credit' | 'admin_debit' | 'transfer_out' | 'transfer_in' | 'svip_gift';
  title: string | null;
  coins: number;
  balance_after: number | null;
  price: Money | null;
  svip_level: number | null;
  note: string | null;
  user: { id: number; display_id: string | null; name: string | null; avatar_url: string | null } | null;
  created_at: string;
};

type History = {
  seller: { id: number; display_id: string; name: string | null; avatar_url: string | null; role: string; coin_balance: number };
  summary: {
    coins_bought: number;
    purchases: number;
    coins_from_admin: number;
    coins_removed_by_admin: number;
    coins_received: number;
    coins_transferred: number;
    transfers: number;
    coins_svip: number;
    svip_gifts: number;
    money_paid: Money[];
    money_received: Money[];
    transfers_without_price: number;
  };
  items: HistoryItem[];
  page: number;
  limit: number;
  has_more: boolean;
};

const KINDS = [
  { key: '', label: 'All' },
  { key: 'transfer', label: 'Transfers to users' },
  { key: 'purchase', label: 'Bought (online)' },
  { key: 'admin', label: 'Admin added / removed' },
  { key: 'svip', label: 'SVIP given' },
];

const KIND_LABEL: Record<HistoryItem['kind'], { text: string; tone: string }> = {
  purchase: { text: 'Bought online', tone: 'green' },
  admin_credit: { text: 'Added by admin', tone: 'green' },
  admin_debit: { text: 'Removed by admin', tone: 'red' },
  transfer_out: { text: 'Sent to user', tone: 'amber' },
  transfer_in: { text: 'Received', tone: 'green' },
  svip_gift: { text: 'SVIP given', tone: 'amber' },
};

const n = (v: number) => v.toLocaleString('en-US');
const money = (list: Money[]) => (list.length ? list.map((m) => `${m.currency} ${n(m.amount)}`).join(' + ') : '—');
const when = (iso: string) =>
  new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

export default function SellerHistoryPage() {
  const { token } = useAdminAuth();
  const [sellers, setSellers] = useState<SellerAccount[]>([]);
  const [sellerId, setSellerId] = useState<number | null>(null);
  const [pick, setPick] = useState('');
  const [kind, setKind] = useState('');
  const [userQ, setUserQ] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<History | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // ?seller=<account id> from the Coin Sellers page.
  useEffect(() => {
    const id = Number(new URLSearchParams(window.location.search).get('seller'));
    if (id > 0) setSellerId(id);
  }, []);

  useEffect(() => {
    if (!token) return;
    api<{ data?: { sellers: SellerAccount[] } }>('/admin/coin-sellers/accounts', token)
      .then((r) => setSellers(r.data?.sellers ?? []))
      .catch(() => setSellers([]));
  }, [token]);

  const load = useCallback(async () => {
    if (!token || !sellerId) return;
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ page: String(page), limit: '30' });
      if (kind) qs.set('kind', kind);
      if (userQ.trim()) qs.set('user', userQ.trim());
      if (from) qs.set('from', from);
      if (to) qs.set('to', to);
      const res = await api<{ data?: History }>(`/admin/coin-sellers/history/${sellerId}?${qs}`, token);
      setData(res.data ?? null);
    } catch (e) {
      setError(errorText(e, 'Failed to load history'));
    } finally {
      setLoading(false);
    }
  }, [token, sellerId, page, kind, userQ, from, to]);

  useEffect(() => {
    const t = setTimeout(() => void load(), userQ ? 350 : 0);
    return () => clearTimeout(t);
  }, [load, userQ]);

  const filtered = useMemo(() => {
    const term = pick.trim().toLowerCase();
    if (!term) return sellers;
    return sellers.filter((s) => s.display_id.includes(term) || (s.name ?? '').toLowerCase().includes(term));
  }, [sellers, pick]);

  function choose(id: number) {
    setSellerId(id);
    setPage(1);
    setData(null);
    window.history.replaceState(null, '', `?seller=${id}`);
  }

  const resetPage = <T,>(set: (v: T) => void) => (v: T) => {
    set(v);
    setPage(1);
  };

  const s = data?.summary;

  return (
    <main className="cp-page">
      <style dangerouslySetInnerHTML={{ __html: PAGE_STYLES }} />

      <div className="cp-header">
        <div>
          <h1>Seller History</h1>
          <p>
            Pick a coin seller to see what they bought, what admin added, and every coin transfer they made — with the money
            they said they got. Use the user ID filter to check a complaint (e.g. “I paid but got no coins”).
          </p>
        </div>
        <div className="cp-header-actions">
          <Link className="cp-btn cp-btn-ghost cp-btn-lg" href="/coin-sellers">
            ← Coin Sellers
          </Link>
        </div>
      </div>

      <div className="sh-layout">
        <div className="cp-card sh-pick">
          <div className="cp-toolbar">
            <SearchBox value={pick} onChange={setPick} placeholder="Find seller by name or ID" />
          </div>
          <div className="sh-list">
            {filtered.length === 0 && <div className="sh-empty">No coin sellers</div>}
            {filtered.map((x) => (
              <button
                key={x.id}
                type="button"
                className={`sh-seller ${x.id === sellerId ? 'is-active' : ''}`}
                onClick={() => choose(x.id)}
              >
                <Avatar name={x.name} url={x.avatar_url} size={30} />
                <span style={{ minWidth: 0, flex: 1 }}>
                  <span className="cp-name">{x.name ?? 'Unnamed'}</span>
                  <span className="cp-sub">
                    ID {x.display_id} · 🪙 {n(x.coin_balance)}
                    {!x.active && ' · suspended'}
                  </span>
                </span>
              </button>
            ))}
          </div>
        </div>

        <div className="sh-main">
          {!sellerId ? (
            <div className="cp-card sh-empty">Pick a seller on the left.</div>
          ) : (
            <>
              {data && (
                <div className="cp-card sh-who">
                  <div className="cp-user">
                    <Avatar name={data.seller.name} url={data.seller.avatar_url} />
                    <div>
                      <div className="cp-name">{data.seller.name ?? 'Unnamed'}</div>
                      <div className="cp-sub">
                        ID {data.seller.display_id} · role {data.seller.role} · balance now 🪙 {n(data.seller.coin_balance)}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {s && (
                <div className="cp-kpis">
                  <div className="cp-kpi">
                    <div className="cp-kpi-label">Bought online</div>
                    <div className="cp-kpi-value">🪙 {n(s.coins_bought)}</div>
                    <div className="cp-kpi-sub">
                      {s.purchases} purchases · paid {money(s.money_paid)}
                    </div>
                  </div>
                  <div className="cp-kpi">
                    <div className="cp-kpi-label">Added by admin</div>
                    <div className="cp-kpi-value">🪙 {n(s.coins_from_admin)}</div>
                    <div className="cp-kpi-sub">
                      {s.coins_removed_by_admin ? `removed 🪙 ${n(s.coins_removed_by_admin)}` : 'nothing removed'}
                      {s.coins_received ? ` · received 🪙 ${n(s.coins_received)}` : ''}
                    </div>
                  </div>
                  <div className="cp-kpi">
                    <div className="cp-kpi-label">Sent to users</div>
                    <div className="cp-kpi-value">🪙 {n(s.coins_transferred)}</div>
                    <div className="cp-kpi-sub">{s.transfers} transfers</div>
                  </div>
                  <div className="cp-kpi">
                    <div className="cp-kpi-label">Money received (seller entered)</div>
                    <div className="cp-kpi-value sh-small">{money(s.money_received)}</div>
                    <div className="cp-kpi-sub">{s.transfers_without_price} transfers with no amount</div>
                  </div>
                  <div className="cp-kpi">
                    <div className="cp-kpi-label">SVIP given</div>
                    <div className="cp-kpi-value">🪙 {n(s.coins_svip)}</div>
                    <div className="cp-kpi-sub">{s.svip_gifts} times</div>
                  </div>
                </div>
              )}

              <div className="cp-card">
                <div className="cp-toolbar">
                  <div className="cp-chips">
                    {KINDS.map((k) => (
                      <button
                        key={k.key}
                        type="button"
                        className={`cp-chip ${kind === k.key ? 'is-active' : ''}`}
                        onClick={() => resetPage(setKind)(k.key)}
                      >
                        {k.label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="cp-toolbar">
                  <SearchBox value={userQ} onChange={resetPage(setUserQ)} placeholder="User ID (other side of the transfer)" />
                  <span className="cp-custom-range">
                    From <input type="date" value={from} onChange={(e) => resetPage(setFrom)(e.target.value)} />
                    to <input type="date" value={to} onChange={(e) => resetPage(setTo)(e.target.value)} />
                    {(from || to) && (
                      <button type="button" className="cp-btn cp-btn-ghost" onClick={() => { setFrom(''); setTo(''); setPage(1); }}>
                        Clear
                      </button>
                    )}
                  </span>
                  <button type="button" className="cp-btn cp-btn-ghost cp-btn-lg" onClick={() => void load()}>
                    Refresh
                  </button>
                </div>

                {error && <div className="cp-alert" style={{ margin: '0 20px 12px' }}>{error}</div>}

                <div className="cp-table-wrap">
                  <table className="cp-table is-stack">
                    <thead>
                      <tr>
                        <th className="cp-th">When (IST)</th>
                        <th className="cp-th">What</th>
                        <th className="cp-th">User</th>
                        <th className="cp-th cp-num">Coins</th>
                        <th className="cp-th cp-num">Money</th>
                        <th className="cp-th cp-num">Balance after</th>
                        <th className="cp-th">Note</th>
                      </tr>
                    </thead>
                    <tbody>
                      {loading && !data ? (
                        <tr><td className="cp-td sh-empty" colSpan={7}>Loading…</td></tr>
                      ) : !data || data.items.length === 0 ? (
                        <tr><td className="cp-td sh-empty" colSpan={7}>Nothing found</td></tr>
                      ) : (
                        data.items.map((it) => (
                          <tr key={it.id} className="cp-row">
                            <td className="cp-td cp-nowrap" data-label="When">{when(it.created_at)}</td>
                            <td className="cp-td" data-label="What">
                              <span className={`cp-badge ${KIND_LABEL[it.kind].tone}`}>
                                {KIND_LABEL[it.kind].text}
                                {it.svip_level ? ` ${it.svip_level}` : ''}
                              </span>
                            </td>
                            <td className="cp-td" data-label="User">
                              {it.user ? (
                                <div className="cp-user">
                                  <Avatar name={it.user.name} url={it.user.avatar_url} size={26} />
                                  <div style={{ minWidth: 0 }}>
                                    <div className="cp-name">{it.user.name ?? 'Unnamed'}</div>
                                    <div className="cp-sub">ID {it.user.display_id ?? it.user.id}</div>
                                  </div>
                                </div>
                              ) : (
                                <span className="cp-sub">—</span>
                              )}
                            </td>
                            <td className={`cp-td cp-num ${it.coins < 0 ? 'sh-out' : 'sh-in'}`} data-label="Coins">
                              {it.coins > 0 ? '+' : ''}
                              {n(it.coins)}
                            </td>
                            <td className="cp-td cp-num" data-label="Money">
                              {it.price ? `${it.price.currency} ${n(it.price.amount)}` : it.kind === 'transfer_out' ? <span className="sh-warn">not entered</span> : '—'}
                            </td>
                            <td className="cp-td cp-num" data-label="Balance after">{it.balance_after !== null ? n(it.balance_after) : '—'}</td>
                            <td className="cp-td" data-label="Note">{it.note ?? ''}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>

                {data && (data.page > 1 || data.has_more) && (
                  <div className="cp-pager">
                    <div className="cp-pager-info">Page <strong>{data.page}</strong></div>
                    <div className="cp-pager-controls">
                      <button type="button" className="cp-page-btn" disabled={page <= 1 || loading} onClick={() => setPage(page - 1)}>‹ Prev</button>
                      <button type="button" className="cp-page-btn" disabled={!data.has_more || loading} onClick={() => setPage(page + 1)}>Next ›</button>
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </main>
  );
}

const PAGE_STYLES = `
.sh-layout { display: grid; grid-template-columns: 280px minmax(0, 1fr); gap: 16px; align-items: start; }
@media (max-width: 900px) { .sh-layout { grid-template-columns: 1fr; } }
.sh-pick { position: sticky; top: 16px; }
.sh-list { max-height: 70vh; overflow-y: auto; padding: 0 8px 8px; display: grid; gap: 2px; }
.cp-page .sh-seller { display: flex; align-items: center; gap: 10px; padding: 8px; background: #fff; border: 1px solid transparent; border-radius: 9px; text-align: left; width: 100%; cursor: pointer; color: inherit; font-weight: 400; }
.cp-page .sh-seller:hover { background: #f3f4f6; }
.cp-page .sh-seller.is-active { background: #eef2ff; border-color: #c7d2fe; }
.sh-seller .cp-name, .sh-seller .cp-sub { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sh-main { min-width: 0; }
.sh-who { padding: 14px 18px; margin-bottom: 16px; }
.sh-empty { text-align: center; color: #9ca3af; padding: 32px; }
.sh-in { color: #059669; font-weight: 600; }
.sh-out { color: #b45309; font-weight: 600; }
.sh-warn { color: #dc2626; font-size: 0.8rem; font-weight: 600; }
.cp-kpi-value.sh-small { font-size: 1.1rem; }
`;
