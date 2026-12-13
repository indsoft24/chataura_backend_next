'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '@/lib/api';
import { useAdminAuth } from '@/hooks/useAdminAuth';
import { atLeast, readTier, type AdminTier } from '@/lib/tier';
import {
  Avatar,
  EmptyRow,
  Field,
  Kpi,
  Modal,
  PageHeader,
  Pager,
  SearchBox,
  Section,
  SkeletonRows,
  Switch,
  Tabs,
  downloadCsv,
  errorText,
  formatDate,
  relativeTime,
  useConfirm,
  useToasts,
} from '@/components/admin-ui';

// The cash card admin service already returns { data }, and the global interceptor wraps it again in { success, data }: unwrap one level.
const ccApi = <T,>(path: string, token: string, init?: RequestInit) => api<{ data: T }>(path, token, init).then((r) => r.data);

// ─── Types (match backend cash-card-admin.service.ts) ─────────────────────

type Person = {
  id: number;
  display_id: string;
  name: string;
  email: string | null;
  avatar_url: string | null;
  role: string;
  active: boolean;
} | null;

type Kind = 'EARN' | 'REDEEM' | 'TO_SELLER' | 'FROM_USER' | 'SETTLE' | 'EXPIRE' | 'REVERSE' | 'ADMIN_ADJUST';
const KINDS: Kind[] = ['EARN', 'REDEEM', 'TO_SELLER', 'FROM_USER', 'SETTLE', 'EXPIRE', 'REVERSE', 'ADMIN_ADJUST'];
const KIND_LABEL: Record<Kind, string> = {
  EARN: 'Earned',
  REDEEM: 'Redeemed',
  TO_SELLER: 'Sent to seller',
  FROM_USER: 'From user',
  SETTLE: 'Settled',
  EXPIRE: 'Expired',
  REVERSE: 'Taken back',
  ADMIN_ADJUST: 'Admin fix',
};
const KIND_TONE: Record<Kind, string> = {
  EARN: 'green',
  REDEEM: 'indigo',
  TO_SELLER: 'blue',
  FROM_USER: 'blue',
  SETTLE: 'indigo',
  EXPIRE: 'gray',
  REVERSE: 'red',
  ADMIN_ADJUST: 'amber',
};

type LedgerItem = {
  id: string;
  kind: Kind;
  user: Person;
  amount_paise: number;
  balance_after_paise: number;
  level: number | null;
  coins: number | null;
  source_id: string | null;
  other_user: Person;
  admin: Person;
  reason: string | null;
  reference_id: string;
  created_at: string;
};
type Paged<T> = { items: T[]; total: number; page: number; limit: number; total_pages: number };

type Dashboard = {
  settings: { enabled: boolean; start_at: string | null };
  totals: Record<'today' | 'd7' | 'd30', Record<Kind, number>>;
  held: { users_paise: number; sellers_paise: number; user_wallets: number; seller_wallets: number; expiring_24h_paise: number };
  worker: { last_tx_id: string; behind: number; updated_at: string } | null;
  alerts: {
    refunded: { source_id: string; coin_transaction_id: string; payment_id: string; payer: Person; amount_paise: number; paid_paise: number; created_at: string }[];
    shortfalls: { source_id: string; payer: Person; paid_paise: number; shortfall_paise: number; reversed_at: string }[];
    broken_wallets: number;
  };
};

type UserView = {
  user: NonNullable<Person> & { created_at: string };
  in_tree: boolean;
  joined_tree_at: string | null;
  wallet: { balance_paise: number; stored_paise: number; expires_at: string | null; expired_not_cleared: boolean };
  totals: Record<Kind, number>;
  upline: { level: number; paid: boolean; user: Person }[];
  team: { level: number; count: number; paid: boolean }[];
};

type SourceView = {
  transaction: { id: string; type: string; coins: number; reference_id: string | null; created_at: string; payer: Person };
  source: { id: string; kind: string; status: string; skip_reason: string | null; amount_paise: number; paid_paise: number; shortfall_paise: number } | null;
  not_processed_reason: string | null;
  rows: LedgerItem[];
};

type SellerRow = {
  seller: Person;
  balance_paise: number;
  balance_coins: number;
  received_paise: number;
  last_received_at: string | null;
  settled_paise: number;
  settled_coins: number;
  last_settled_at: string | null;
};

type Settings = {
  cash_card_enabled: boolean;
  cash_card_start_at: string | null;
  cash_card_paid_levels: number;
  cash_card_level1_pct: number;
  cash_card_other_pct: number;
  cash_card_valid_days: number;
  cash_card_seller_coins_per_inr: number;
  cash_card_redeem_min_inr: number;
  cash_card_seller_min_inr: number;
  cash_card_admin_big_inr: number;
};
type SettingsLog = { id: string; admin: Person; before: Partial<Settings>; after: Partial<Settings>; created_at: string };

// ─── Helpers ──────────────────────────────────────────────────────────────

const rs = (paise: number) =>
  `${paise < 0 ? '−' : ''}₹${(Math.abs(paise) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const coinsText = (n: number) => n.toLocaleString('en-IN');

/** "121" / "121.5" / "-50" → paise, or null when it is not a money amount. */
function toPaise(text: string, allowNegative = false): number | null {
  const t = text.trim().replace(/,/g, '');
  const re = allowNegative ? /^-?\d{1,9}(\.\d{1,2})?$/ : /^\d{1,9}(\.\d{1,2})?$/;
  if (!re.test(t)) return null;
  return Math.round(Number(t) * 100);
}

const newRequestId = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;

const IST_MS = 330 * 60 * 1000;
/** ISO → value for <input type="datetime-local">, in IST. */
const isoToIstInput = (iso: string | null) => (iso ? new Date(new Date(iso).getTime() + IST_MS).toISOString().slice(0, 16) : '');
/** <input type="datetime-local"> value read as IST → ISO. */
const istInputToIso = (v: string) => (v ? new Date(`${v}:00+05:30`).toISOString() : null);
/** <input type="date"> value read as IST midnight → ISO. */
const istDayToIso = (d: string, addDays = 0) =>
  d ? new Date(new Date(`${d}T00:00:00+05:30`).getTime() + addDays * 86400000).toISOString() : '';

function Who({ p, sub }: { p: Person; sub?: React.ReactNode }) {
  if (!p) return <span className="cc-muted">—</span>;
  return (
    <div className="cc-who">
      <Avatar name={p.name} url={p.avatar_url} size={28} />
      <div>
        <div className="cc-who-name">
          {p.name}
          {p.role === 'seller' && <span className="cp-badge blue" style={{ marginLeft: 6 }}>Seller</span>}
          {!p.active && <span className="cp-badge red" style={{ marginLeft: 6 }}>Inactive</span>}
        </div>
        <div className="cc-muted">ID {p.display_id}{sub ? <> · {sub}</> : null}</div>
      </div>
    </div>
  );
}

function KindBadge({ kind }: { kind: Kind }) {
  return <span className={`cp-badge ${KIND_TONE[kind] ?? 'gray'}`}>{KIND_LABEL[kind] ?? kind}</span>;
}

function Amount({ paise }: { paise: number }) {
  return <span className={paise < 0 ? 'cc-neg' : 'cc-pos'}>{paise > 0 ? '+' : ''}{rs(paise)}</span>;
}

const STYLES = `
.cc-muted { color: var(--cp-muted); font-size: 0.8rem; }
.cc-who { display: flex; align-items: center; gap: 10px; min-width: 0; }
.cc-tree-row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding-top: 8px; padding-bottom: 8px; border-bottom: 1px solid var(--cp-border, #e5e7eb); }
.cc-tree-toggle { width: 28px; height: 28px; border: 1px solid var(--cp-border, #e5e7eb); border-radius: 6px; background: transparent; cursor: pointer; font-size: 0.9rem; flex: none; }
.cc-tree-toggle:disabled { cursor: default; opacity: 0.4; }
.cc-tree-who { min-width: 220px; flex: 1 1 220px; }
.cc-tree-stat { font-size: 0.85rem; white-space: nowrap; }
.cc-who-name { font-weight: 600; display: flex; align-items: center; flex-wrap: wrap; }
.cc-pos { color: #047857; font-weight: 600; white-space: nowrap; }
.cc-neg { color: #b91c1c; font-weight: 600; white-space: nowrap; }
.cc-row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.cc-grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 16px; }
.cc-kv { display: grid; grid-template-columns: auto 1fr; gap: 6px 16px; font-size: 0.88rem; }
.cc-kv dt { color: var(--cp-muted); }
.cc-kv dd { margin: 0; font-weight: 600; }
.cc-note { background: #fffbeb; color: #92400e; border: 1px solid #fde68a; border-radius: 9px; padding: 10px 12px; font-size: 0.85rem; }
.cc-filters { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 10px 12px; padding: 14px 20px; }
.cc-filters input, .cc-filters select { width: 100%; }
.cc-big { font-size: 1.4rem; font-weight: 700; }
.cc-steps { display: grid; gap: 14px; }
.cc-preview { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; text-align: center; }
.cc-preview > div { background: #f9fafb; border: 1px solid var(--cp-border); border-radius: 10px; padding: 10px; }
.cc-preview b { display: block; font-size: 1.05rem; margin-top: 4px; }
`;

type Tab = 'overview' | 'user' | 'recharge' | 'sellers' | 'ledger' | 'settings';

// ─── Page ─────────────────────────────────────────────────────────────────

export default function CashCardPage() {
  const { token, loading } = useAdminAuth();
  const [tier, setTier] = useState<AdminTier | null>(null);
  const [tab, setTab] = useState<Tab>('overview');
  const [userQuery, setUserQuery] = useState('');
  const [rechargeQuery, setRechargeQuery] = useState('');
  const { toast, toastNode } = useToasts();
  useEffect(() => setTier(readTier()), []);
  const isSuper = atLeast(tier, 'superadmin');

  const openUser = (q: string) => {
    setUserQuery(q);
    setTab('user');
  };
  const openRecharge = (q: string) => {
    setRechargeQuery(q);
    setTab('recharge');
  };

  if (loading || !token) return <main className="cp-page" />;
  return (
    <main className="cp-page">
      <style dangerouslySetInnerHTML={{ __html: STYLES }} />
      <PageHeader
        title="Cash Card"
        subtitle="Referral cash cards: when a referred user recharges (Razorpay INR or a seller transfer), up to 8 levels above them earn a share. Users redeem from ₹100 for a coin package or send it to a coin seller. A user card expires 7 days after the first card; seller cards never expire."
      />
      <div style={{ marginBottom: 16 }}>
        <Tabs
          value={tab}
          onChange={setTab}
          tabs={[
            { value: 'overview', label: 'Overview' },
            { value: 'user', label: 'User lookup' },
            { value: 'recharge', label: 'Recharge lookup' },
            { value: 'sellers', label: 'Sellers' },
            { value: 'ledger', label: 'History' },
            ...(isSuper ? [{ value: 'settings' as Tab, label: 'Settings' }] : []),
          ]}
        />
      </div>
      {tab === 'overview' && <Overview token={token} toast={toast} onUser={openUser} onRecharge={openRecharge} />}
      {tab === 'user' && <UserLookup token={token} toast={toast} initial={userQuery} onRecharge={openRecharge} isSuper={isSuper} />}
      {tab === 'recharge' && <RechargeLookup token={token} toast={toast} initial={rechargeQuery} onUser={openUser} />}
      {tab === 'sellers' && <Sellers token={token} toast={toast} onUser={openUser} isSuper={isSuper} />}
      {tab === 'ledger' && <LedgerPanel token={token} toast={toast} onUser={openUser} onRecharge={openRecharge} withFilters />}
      {tab === 'settings' && isSuper && <SettingsPanel token={token} toast={toast} />}
      {toastNode}
    </main>
  );
}

type ToastFn = (kind: 'success' | 'error', text: string) => void;

// ─── Overview ─────────────────────────────────────────────────────────────

function Overview({ token, toast, onUser, onRecharge }: { token: string; toast: ToastFn; onUser: (q: string) => void; onRecharge: (q: string) => void }) {
  const [d, setD] = useState<Dashboard | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [reverseId, setReverseId] = useState<string | null>(null);
  const [win, setWin] = useState<'today' | 'd7' | 'd30'>('today');

  const load = useCallback(async () => {
    setErr(null);
    try {
      const r = await ccApi<{ data: Dashboard }>('/admin/cash-card/dashboard', token);
      setD(r.data);
    } catch (e) {
      setErr(errorText(e, 'Could not load the dashboard'));
    }
  }, [token]);
  useEffect(() => void load(), [load]);

  const t = d?.totals[win];
  const v = (k: Kind) => (t ? rs(t[k]) : '…');
  return (
    <>
      {err && <div className="cp-alert is-flush" style={{ marginBottom: 14 }}>{err}</div>}
      {d && (
        <div className={`cp-alert is-flush ${d.settings.enabled ? 'is-success' : ''}`} style={{ marginBottom: 14 }}>
          {d.settings.enabled
            ? `Cash card is ON. Recharges made after ${formatDate(d.settings.start_at)} pay uplines.`
            : 'Cash card is OFF: no new cards are paid. Users can still use what they hold.'}
        </div>
      )}
      <div className="cc-row" style={{ marginBottom: 10 }}>
        <Tabs
          value={win}
          onChange={setWin}
          tabs={[
            { value: 'today', label: 'Today (IST)' },
            { value: 'd7', label: 'Last 7 days' },
            { value: 'd30', label: 'Last 30 days' },
          ]}
        />
        <button type="button" className="cp-btn cp-btn-soft" onClick={() => void load()}>Refresh</button>
      </div>
      <div className="cp-kpis">
        <Kpi label="Paid to uplines" value={v('EARN')} tone="green" />
        <Kpi label="Redeemed for coins" value={v('REDEEM')} />
        <Kpi label="Sent to sellers" value={v('TO_SELLER')} />
        <Kpi label="Settled to sellers" value={v('SETTLE')} sub="Turned into coins" />
        <Kpi label="Expired" value={v('EXPIRE')} tone="muted" />
        <Kpi label="Taken back (refunds)" value={v('REVERSE')} tone="red" />
        <Kpi label="Admin fixes" value={v('ADMIN_ADJUST')} tone="amber" />
      </div>
      <div className="cp-kpis">
        <Kpi label="Held by users" value={d ? rs(d.held.users_paise) : '…'} sub={d ? `${d.held.user_wallets} cards` : undefined} tone="indigo" />
        <Kpi label="Held by sellers" value={d ? rs(d.held.sellers_paise) : '…'} sub={d ? `${d.held.seller_wallets} sellers — waiting to settle` : undefined} />
        <Kpi label="Expiring in 24 h" value={d ? rs(d.held.expiring_24h_paise) : '…'} tone="amber" />
        <Kpi
          label="Worker"
          value={d ? (d.worker ? (d.worker.behind > 0 ? `${d.worker.behind} behind` : 'Up to date') : 'Not started') : '…'}
          sub={d?.worker ? `Last run ${relativeTime(d.worker.updated_at)}` : 'Runs every minute while on'}
          tone={d?.worker && d.worker.behind > 500 ? 'red' : 'muted'}
        />
      </div>

      {d && d.alerts.broken_wallets > 0 && (
        <div className="cp-alert is-flush" style={{ marginBottom: 14 }}>
          {d.alerts.broken_wallets} card balance(s) do not match their history. Tell the developer before making any fix.
        </div>
      )}

      <Section
        title={`Refunded recharges still paid (${d?.alerts.refunded.length ?? 0})`}
        subtitle="Razorpay refunded these payments, but the uplines still hold what they earned. Take it back: each person loses what they still hold, never below 0."
      >
        <div className="cp-table-wrap">
          <table className="cp-table">
            <thead>
              <tr>
                <th className="cp-th">Payer</th>
                <th className="cp-th">Payment</th>
                <th className="cp-th">Recharge</th>
                <th className="cp-th">Paid out</th>
                <th className="cp-th">When</th>
                <th className="cp-th" />
              </tr>
            </thead>
            <tbody>
              {!d ? (
                <SkeletonRows cols={6} rows={2} />
              ) : d.alerts.refunded.length === 0 ? (
                <EmptyRow cols={6} title="Nothing to take back" hint="No refunded recharge has unpaid-back cards." />
              ) : (
                d.alerts.refunded.map((r) => (
                  <tr key={r.source_id}>
                    <td className="cp-td"><Who p={r.payer} /></td>
                    <td className="cp-td">
                      <button type="button" className="cp-btn cp-btn-ghost" onClick={() => onRecharge(r.payment_id)}>{r.payment_id}</button>
                    </td>
                    <td className="cp-td">{rs(r.amount_paise)}</td>
                    <td className="cp-td">{rs(r.paid_paise)}</td>
                    <td className="cp-td">{formatDate(r.created_at)}</td>
                    <td className="cp-td">
                      <button type="button" className="cp-btn cp-btn-danger-soft" onClick={() => setReverseId(r.source_id)}>Take back…</button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </Section>

      <Section title={`Shortfalls (${d?.alerts.shortfalls.length ?? 0})`} subtitle="Taken back, but some people had already spent part of it. This money could not be recovered.">
        <div className="cp-table-wrap">
          <table className="cp-table">
            <thead>
              <tr>
                <th className="cp-th">Payer</th>
                <th className="cp-th">Paid out</th>
                <th className="cp-th">Not recovered</th>
                <th className="cp-th">Taken back</th>
                <th className="cp-th" />
              </tr>
            </thead>
            <tbody>
              {!d ? (
                <SkeletonRows cols={5} rows={2} />
              ) : d.alerts.shortfalls.length === 0 ? (
                <EmptyRow cols={5} title="No shortfalls" hint="Every take-back recovered the full amount." />
              ) : (
                d.alerts.shortfalls.map((r) => (
                  <tr key={r.source_id}>
                    <td className="cp-td">
                      <button type="button" className="cp-btn cp-btn-ghost" onClick={() => r.payer && onUser(String(r.payer.id))}><Who p={r.payer} /></button>
                    </td>
                    <td className="cp-td">{rs(r.paid_paise)}</td>
                    <td className="cp-td cc-neg">{rs(r.shortfall_paise)}</td>
                    <td className="cp-td">{formatDate(r.reversed_at)}</td>
                    <td className="cp-td" />
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </Section>

      {reverseId && (
        <ReverseModal
          token={token}
          sourceId={reverseId}
          onClose={() => setReverseId(null)}
          onDone={(msg) => {
            setReverseId(null);
            toast('success', msg);
            void load();
          }}
        />
      )}
    </>
  );
}

// ─── Team tree (one level loaded at a time) ──────────────────────────────

type TeamNode = {
  user: Person;
  joined_at: string;
  direct_count: number;
  team_count: number;
  earned_paise: number;
  balance_paise: number;
  root_earned_paise: number;
};

function TeamTree({ token, parentId, root, depth = 1 }: { token: string; parentId: number; root: NonNullable<Person>; depth?: number }) {
  const [items, setItems] = useState<TeamNode[]>([]);
  const [page, setPage] = useState(1);
  const [more, setMore] = useState(false);
  const [total, setTotal] = useState(0);
  const [busy, setBusy] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<Record<number, boolean>>({});

  const load = useCallback(
    async (p: number) => {
      setBusy(true);
      setErr(null);
      try {
        const r = await ccApi<{ data: { items: TeamNode[]; total: number; has_more: boolean } }>(
          `/admin/cash-card/team?parent=${parentId}&root=${root.id}&page=${p}`,
          token,
        );
        setItems((prev) => (p === 1 ? r.data.items : [...prev, ...r.data.items]));
        setTotal(r.data.total);
        setMore(r.data.has_more);
        setPage(p);
      } catch (e) {
        setErr(errorText(e, 'Could not load the team'));
      } finally {
        setBusy(false);
      }
    },
    [token, parentId, root.id],
  );
  useEffect(() => void load(1), [load]);

  const pad = { paddingLeft: (depth - 1) * 28 };
  if (err) return <div className="cp-alert is-flush" style={{ marginLeft: pad.paddingLeft }}>{err}</div>;
  if (!busy && items.length === 0 && depth === 1) return <div className="cc-muted">Nobody joined with this user&apos;s invite yet.</div>;
  return (
    <div className="cc-tree">
      {depth === 1 && total > 0 && <div className="cc-muted" style={{ marginBottom: 8 }}>{total.toLocaleString('en-IN')} people invited directly</div>}
      {items.map((n) => {
        const id = n.user?.id ?? 0;
        const isOpen = !!open[id];
        return (
          <div key={id}>
            <div className="cc-tree-row" style={pad}>
              <button
                type="button"
                className="cc-tree-toggle"
                disabled={n.direct_count === 0}
                onClick={() => setOpen((o) => ({ ...o, [id]: !o[id] }))}
                aria-label={isOpen ? 'Close team' : 'Open team'}
              >
                {n.direct_count === 0 ? '·' : isOpen ? '▾' : '▸'}
              </button>
              <span className="cp-badge gray">L{depth}</span>
              <div className="cc-tree-who"><Who p={n.user} sub={`joined ${formatDate(n.joined_at)}`} /></div>
              <div className="cc-tree-stat"><b>{n.direct_count.toLocaleString('en-IN')}</b> direct · <b>{n.team_count.toLocaleString('en-IN')}</b> team</div>
              <div className="cc-tree-stat">Card earned <b>{rs(n.earned_paise)}</b> · holds <b>{rs(n.balance_paise)}</b></div>
              <div className="cc-tree-stat">Earned for {root.name}: <b>{rs(n.root_earned_paise)}</b></div>
            </div>
            {isOpen && n.user && <TeamTree token={token} parentId={n.user.id} root={root} depth={depth + 1} />}
          </div>
        );
      })}
      {busy && <div className="cc-muted" style={pad}>Loading…</div>}
      {!busy && more && (
        <div style={pad}>
          <button type="button" className="cp-btn cp-btn-soft" onClick={() => void load(page + 1)}>
            Show more ({(total - items.length).toLocaleString('en-IN')} left)
          </button>
        </div>
      )}
    </div>
  );
}

// ─── Take back (reverse) one recharge ─────────────────────────────────────

type ReversePreview = {
  source_id: string;
  status: string;
  lines: { level: number | null; user: Person; earned_paise: number; balance_now_paise: number; take_paise: number; shortfall_paise: number }[];
  totals: { earned_paise: number; take_paise: number; shortfall_paise: number };
};

function ReverseModal({ token, sourceId, onClose, onDone }: { token: string; sourceId: string; onClose: () => void; onDone: (msg: string) => void }) {
  const [p, setP] = useState<ReversePreview | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    ccApi<{ data: ReversePreview }>(`/admin/cash-card/source/${sourceId}/reverse`, token, {
      method: 'POST',
      body: JSON.stringify({ preview: true }),
    })
      .then((r) => setP(r.data))
      .catch((e) => setErr(errorText(e, 'Could not load the preview')));
  }, [token, sourceId]);

  async function submit() {
    setBusy(true);
    setErr(null);
    try {
      const r = await ccApi<{ data: { taken_paise: number; shortfall_paise: number } }>(`/admin/cash-card/source/${sourceId}/reverse`, token, {
        method: 'POST',
        body: JSON.stringify({ reason: reason.trim() }),
      });
      onDone(`Taken back ${rs(r.data.taken_paise)}${r.data.shortfall_paise > 0 ? `, ${rs(r.data.shortfall_paise)} could not be recovered` : ''}.`);
    } catch (e) {
      setErr(errorText(e, 'Take back failed'));
    } finally {
      setBusy(false);
    }
  }

  const done = p && p.status !== 'paid';
  return (
    <Modal
      title="Take back cash cards from one recharge"
      size="wide"
      onClose={onClose}
      busy={busy}
      onSubmit={() => void submit()}
      footer={
        <>
          <button type="button" className="cp-btn cp-btn-ghost" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="submit" className="cp-btn cp-btn-solid tone-danger" disabled={busy || !p || !!done || reason.trim().length < 5}>
            {busy ? 'Working…' : `Take back ${p ? rs(p.totals.take_paise) : ''}`}
          </button>
        </>
      }
    >
      <div className="cc-steps">
        {err && <div className="cp-alert">{err}</div>}
        {done && <div className="cc-note">This recharge is already “{p.status}”. Nothing to do.</div>}
        {!p && !err && <div className="cc-muted">Loading preview…</div>}
        {p && (
          <>
            <div className="cp-table-wrap">
              <table className="cp-table">
                <thead>
                  <tr>
                    <th className="cp-th">Level</th>
                    <th className="cp-th">Person</th>
                    <th className="cp-th">Earned</th>
                    <th className="cp-th">Holds now</th>
                    <th className="cp-th">Will lose</th>
                    <th className="cp-th">Not recovered</th>
                  </tr>
                </thead>
                <tbody>
                  {p.lines.length === 0 ? (
                    <EmptyRow cols={6} title="Nobody earned from this recharge" hint="Nothing to take back." />
                  ) : (
                    p.lines.map((l, i) => (
                      <tr key={i}>
                        <td className="cp-td">L{l.level ?? '–'}</td>
                        <td className="cp-td"><Who p={l.user} /></td>
                        <td className="cp-td">{rs(l.earned_paise)}</td>
                        <td className="cp-td">{rs(l.balance_now_paise)}</td>
                        <td className="cp-td cc-neg">{rs(l.take_paise)}</td>
                        <td className="cp-td">{l.shortfall_paise > 0 ? <span className="cc-neg">{rs(l.shortfall_paise)}</span> : '—'}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            <div className="cc-preview">
              <div>Paid out<b>{rs(p.totals.earned_paise)}</b></div>
              <div>Will take back<b className="cc-neg">{rs(p.totals.take_paise)}</b></div>
              <div>Not recovered<b>{rs(p.totals.shortfall_paise)}</b></div>
            </div>
            <Field label="Reason (kept in history)" hint="At least 5 characters, e.g. “Razorpay refund pay_xxx”.">
              <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} autoFocus />
            </Field>
            <div className="cc-note">This cannot be undone. Nobody goes below ₹0.</div>
          </>
        )}
      </div>
    </Modal>
  );
}

// ─── Money fix modal: admin adjust / seller settle ────────────────────────

type MoneyPreview = {
  user?: Person;
  seller?: Person;
  before_paise: number;
  amount_paise: number;
  after_paise: number;
  coins?: number;
  coins_per_inr?: number;
  expires_at?: string | null;
  starts_new_clock?: boolean;
  needs_superadmin: boolean;
};

function MoneyModal({
  token,
  mode,
  target,
  startAmount,
  isSuper,
  onClose,
  onDone,
}: {
  token: string;
  mode: 'adjust' | 'settle';
  target: NonNullable<Person>;
  startAmount?: number;
  isSuper: boolean;
  onClose: () => void;
  onDone: (msg: string) => void;
}) {
  const [requestId] = useState(newRequestId);
  const [amountText, setAmountText] = useState(startAmount ? (startAmount / 100).toFixed(2) : '');
  const [reason, setReason] = useState('');
  const [retype, setRetype] = useState('');
  const [preview, setPreview] = useState<MoneyPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const amount = toPaise(amountText, mode === 'adjust');
  const retyped = toPaise(retype, mode === 'adjust');
  const path = mode === 'adjust' ? '/admin/cash-card/adjust' : '/admin/cash-card/settle';
  const idKey = mode === 'adjust' ? 'user_id' : 'seller_id';
  const reasonOk = mode === 'settle' || reason.trim().length >= 5;

  async function doPreview() {
    if (amount == null || amount === 0) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await ccApi<{ data: MoneyPreview }>(path, token, {
        method: 'POST',
        body: JSON.stringify({ [idKey]: target.id, amount_paise: amount, preview: true }),
      });
      setPreview(r.data);
      setRetype('');
    } catch (e) {
      setErr(errorText(e, 'Preview failed'));
    } finally {
      setBusy(false);
    }
  }

  async function doSubmit() {
    if (!preview || amount == null) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await ccApi<{ data: MoneyPreview & { replay?: boolean } }>(path, token, {
        method: 'POST',
        body: JSON.stringify({
          [idKey]: target.id,
          amount_paise: amount,
          confirm_amount_paise: retyped,
          reason: reason.trim(),
          request_id: requestId,
        }),
      });
      onDone(
        mode === 'adjust'
          ? `Card changed by ${rs(amount)}. New balance ${rs(r.data.after_paise)}.`
          : `Settled ${rs(amount)} → ${coinsText(r.data.coins ?? 0)} coins added to the seller's wallet.`,
      );
    } catch (e) {
      setErr(errorText(e, 'Failed'));
    } finally {
      setBusy(false);
    }
  }

  const blockedBig = preview?.needs_superadmin && !isSuper;
  return (
    <Modal
      title={mode === 'adjust' ? 'Fix a cash card balance' : 'Settle seller cash cards into coins'}
      onClose={onClose}
      busy={busy}
      onSubmit={() => void (preview ? doSubmit() : doPreview())}
      footer={
        <>
          <button type="button" className="cp-btn cp-btn-ghost" disabled={busy} onClick={preview ? () => setPreview(null) : onClose}>
            {preview ? 'Back' : 'Cancel'}
          </button>
          {preview ? (
            <button type="submit" className={`cp-btn cp-btn-solid ${mode === 'adjust' ? 'tone-danger' : 'tone-success'}`} disabled={busy || retyped !== amount || !reasonOk || !!blockedBig}>
              {busy ? 'Working…' : mode === 'adjust' ? 'Confirm fix' : 'Confirm settle'}
            </button>
          ) : (
            <button type="submit" className="cp-btn cp-btn-primary" disabled={busy || amount == null || amount === 0 || !reasonOk}>
              {busy ? 'Checking…' : 'Preview'}
            </button>
          )}
        </>
      }
    >
      <div className="cc-steps">
        <Who p={target} />
        {err && <div className="cp-alert">{err}</div>}
        {!preview ? (
          <div className="cp-form-grid">
            <Field
              label={mode === 'adjust' ? 'Amount in ₹ (minus to take away)' : 'Amount in ₹ to settle'}
              hint={mode === 'adjust' ? 'Example: 50 adds ₹50, -50 takes ₹50 away.' : 'Starts at the full card balance.'}
            >
              <input value={amountText} onChange={(e) => setAmountText(e.target.value)} inputMode="decimal" autoFocus />
            </Field>
            <Field label={mode === 'adjust' ? 'Reason (kept in history)' : 'Note (optional)'} hint={mode === 'adjust' ? 'At least 5 characters.' : 'Default: “Seller settlement”.'} wide>
              <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
            </Field>
          </div>
        ) : (
          <>
            <div className="cc-preview">
              <div>Now<b>{rs(preview.before_paise)}</b></div>
              <div>Change<b className={mode === 'settle' || preview.amount_paise < 0 ? 'cc-neg' : 'cc-pos'}>{mode === 'settle' ? `−${rs(preview.amount_paise)}` : rs(preview.amount_paise)}</b></div>
              <div>After<b>{rs(preview.after_paise)}</b></div>
            </div>
            {mode === 'settle' && (
              <div className="cc-note">
                The seller gets <b>{coinsText(preview.coins ?? 0)} coins</b> in their wallet ({coinsText(preview.coins_per_inr ?? 0)} coins per ₹1).
              </div>
            )}
            {mode === 'adjust' && preview.starts_new_clock && (
              <div className="cc-note">The card was empty, so a new {preview.expires_at ? `expiry clock starts (ends ${formatDate(preview.expires_at)})` : 'clock starts'}.</div>
            )}
            {mode === 'adjust' && !preview.starts_new_clock && preview.expires_at && <div className="cc-muted">Card expires {formatDate(preview.expires_at)}.</div>}
            {blockedBig && <div className="cp-alert">This amount is above the big-amount limit: only the superadmin can do it.</div>}
            <Field label="Type the amount again to confirm" hint={`Type exactly: ${(amount! / 100).toFixed(2).replace(/\.00$/, '')}`}>
              <input value={retype} onChange={(e) => setRetype(e.target.value)} inputMode="decimal" autoFocus />
            </Field>
            <div className="cc-note">This cannot be undone. It is saved in the history with your name.</div>
          </>
        )}
      </div>
    </Modal>
  );
}

// ─── User lookup ──────────────────────────────────────────────────────────

function UserLookup({ token, toast, initial, onRecharge, isSuper }: { token: string; toast: ToastFn; initial: string; onRecharge: (q: string) => void; isSuper: boolean }) {
  const [q, setQ] = useState(initial);
  const [view, setView] = useState<UserView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [fix, setFix] = useState(false);
  const [reload, setReload] = useState(0);

  const search = useCallback(
    async (term: string) => {
      if (!term.trim()) return;
      setBusy(true);
      setErr(null);
      try {
        const r = await ccApi<{ data: UserView }>(`/admin/cash-card/user?q=${encodeURIComponent(term.trim())}`, token);
        setView(r.data);
        setReload((n) => n + 1);
      } catch (e) {
        setView(null);
        setErr(errorText(e, 'Not found'));
      } finally {
        setBusy(false);
      }
    },
    [token],
  );
  useEffect(() => {
    if (initial) void search(initial);
  }, [initial, search]);

  return (
    <>
      <div className="cc-row" style={{ marginBottom: 14 }}>
        <div style={{ flex: 1, minWidth: 260 }}>
          <SearchBox value={q} onChange={setQ} onEnter={() => void search(q)} placeholder="User ID, display ID or email" />
        </div>
        <button type="button" className="cp-btn cp-btn-primary" disabled={busy} onClick={() => void search(q)}>{busy ? 'Searching…' : 'Search'}</button>
      </div>
      {err && <div className="cp-alert is-flush" style={{ marginBottom: 14 }}>{err}</div>}
      {view && (
        <>
          <div className="cc-grid2" style={{ marginBottom: 16 }}>
            <Section
              title="Card"
              actions={
                <button type="button" className="cp-btn cp-btn-soft" onClick={() => setFix(true)}>Fix balance…</button>
              }
            >
              <div className="cc-steps">
                <Who p={view.user} sub={`joined ${formatDate(view.user.created_at)}`} />
                <div className="cc-big">{rs(view.wallet.balance_paise)}</div>
                <dl className="cc-kv">
                  <dt>Expires</dt>
                  <dd>{view.user.role === 'seller' ? 'Never (seller)' : view.wallet.expires_at ? `${formatDate(view.wallet.expires_at)} (${relativeTime(view.wallet.expires_at)})` : '—'}</dd>
                  <dt>In referral tree</dt>
                  <dd>{view.in_tree ? `Yes, since ${formatDate(view.joined_tree_at)}` : 'No (no accepted invite)'}</dd>
                </dl>
                {view.wallet.expired_not_cleared && (
                  <div className="cc-note">Expired: {rs(view.wallet.stored_paise)} will be cleared to ₹0 by the next run.</div>
                )}
              </div>
            </Section>
            <Section title="Totals (all time)">
              <dl className="cc-kv">
                {KINDS.map((k) => (
                  <FragmentKV key={k} k={KIND_LABEL[k]} v={rs(view.totals[k] ?? 0)} />
                ))}
              </dl>
            </Section>
          </div>
          <div className="cc-grid2" style={{ marginBottom: 16 }}>
            <Section title="Upline (who earns from this user)" subtitle="Level 1 = the person who invited them.">
              <div className="cp-table-wrap">
                <table className="cp-table">
                  <tbody>
                    {view.upline.length === 0 ? (
                      <EmptyRow cols={3} title="No upline" hint="Nobody earns from this user's recharges." />
                    ) : (
                      view.upline.map((u) => (
                        <tr key={u.level}>
                          <td className="cp-td">L{u.level}</td>
                          <td className="cp-td"><Who p={u.user} /></td>
                          <td className="cp-td">{u.paid ? <span className="cp-badge green">Paid level</span> : <span className="cp-badge gray">Not paid</span>}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </Section>
            <Section title="Team (people below)">
              <div className="cp-table-wrap">
                <table className="cp-table">
                  <tbody>
                    {view.team.every((t) => t.count === 0) ? (
                      <EmptyRow cols={3} title="No team yet" hint="Nobody joined with this user's invite yet." />
                    ) : (
                      view.team.map((t) => (
                        <tr key={t.level}>
                          <td className="cp-td">L{t.level}</td>
                          <td className="cp-td">{t.count.toLocaleString('en-IN')} people</td>
                          <td className="cp-td">{t.paid ? <span className="cp-badge green">Paid level</span> : <span className="cp-badge gray">Not paid</span>}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </Section>
          </div>
          <Section title="Team tree" subtitle={`Who joined under whom. Tap ▸ to open a person's team. "Earned for ${view.user.name}" = what this user got from that person and everyone below them.`}>
            <TeamTree token={token} parentId={view.user.id} root={view.user} />
          </Section>
          <LedgerPanel key={`${view.user.id}-${reload}`} token={token} toast={toast} fixed={{ user_id: String(view.user.id) }} onRecharge={onRecharge} title="This user's history" />
          {fix && (
            <MoneyModal
              token={token}
              mode="adjust"
              target={view.user}
              isSuper={isSuper}
              onClose={() => setFix(false)}
              onDone={(msg) => {
                setFix(false);
                toast('success', msg);
                void search(String(view.user.id));
              }}
            />
          )}
        </>
      )}
    </>
  );
}

function FragmentKV({ k, v }: { k: string; v: string }) {
  return (
    <>
      <dt>{k}</dt>
      <dd>{v}</dd>
    </>
  );
}

// ─── Recharge lookup ──────────────────────────────────────────────────────

function RechargeLookup({ token, toast, initial, onUser }: { token: string; toast: ToastFn; initial: string; onUser: (q: string) => void }) {
  const [q, setQ] = useState(initial);
  const [view, setView] = useState<SourceView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reverse, setReverse] = useState(false);

  const search = useCallback(
    async (term: string) => {
      if (!term.trim()) return;
      setBusy(true);
      setErr(null);
      try {
        const r = await ccApi<{ data: SourceView }>(`/admin/cash-card/source?q=${encodeURIComponent(term.trim())}`, token);
        setView(r.data);
      } catch (e) {
        setView(null);
        setErr(errorText(e, 'Not found'));
      } finally {
        setBusy(false);
      }
    },
    [token],
  );
  useEffect(() => {
    if (initial) void search(initial);
  }, [initial, search]);

  const src = view?.source;
  const statusTone = src?.status === 'paid' ? 'green' : src?.status === 'reversed' ? 'red' : 'gray';
  return (
    <>
      <div className="cc-row" style={{ marginBottom: 14 }}>
        <div style={{ flex: 1, minWidth: 260 }}>
          <SearchBox value={q} onChange={setQ} onEnter={() => void search(q)} placeholder="Razorpay payment id (pay_…), transfer reference or coin transaction id" />
        </div>
        <button type="button" className="cp-btn cp-btn-primary" disabled={busy} onClick={() => void search(q)}>{busy ? 'Searching…' : 'Search'}</button>
      </div>
      {err && <div className="cp-alert is-flush" style={{ marginBottom: 14 }}>{err}</div>}
      {view && (
        <>
          <Section
            title="Recharge"
            actions={
              src?.status === 'paid' && src.paid_paise > 0 ? (
                <button type="button" className="cp-btn cp-btn-danger-soft" onClick={() => setReverse(true)}>Take back…</button>
              ) : null
            }
          >
            <div className="cc-grid2">
              <div className="cc-steps">
                <button type="button" className="cp-btn cp-btn-ghost" style={{ justifySelf: 'start' }} onClick={() => view.transaction.payer && onUser(String(view.transaction.payer.id))}>
                  <Who p={view.transaction.payer} />
                </button>
                <dl className="cc-kv">
                  <dt>Type</dt>
                  <dd>{view.transaction.type === 'RECHARGE' ? 'Razorpay recharge' : 'Seller transfer'}</dd>
                  <dt>Reference</dt>
                  <dd>{view.transaction.reference_id ?? '—'}</dd>
                  <dt>Coins</dt>
                  <dd>{coinsText(view.transaction.coins)}</dd>
                  <dt>When</dt>
                  <dd>{formatDate(view.transaction.created_at)}</dd>
                </dl>
              </div>
              <div className="cc-steps">
                {src ? (
                  <dl className="cc-kv">
                    <dt>Status</dt>
                    <dd><span className={`cp-badge ${statusTone}`}>{src.status}</span>{src.skip_reason ? <span className="cc-muted"> · {src.skip_reason.replace(/_/g, ' ')}</span> : null}</dd>
                    <dt>Counted as</dt>
                    <dd>{rs(src.amount_paise)}</dd>
                    <dt>Paid to uplines</dt>
                    <dd>{rs(src.paid_paise)}</dd>
                    {src.shortfall_paise > 0 && (
                      <>
                        <dt>Not recovered</dt>
                        <dd className="cc-neg">{rs(src.shortfall_paise)}</dd>
                      </>
                    )}
                  </dl>
                ) : (
                  <div className="cc-note">{view.not_processed_reason}</div>
                )}
              </div>
            </div>
          </Section>
          <Section title="Who got what">
            <LedgerTable items={view.rows} loading={false} onUser={onUser} />
          </Section>
          {reverse && src && (
            <ReverseModal
              token={token}
              sourceId={src.id}
              onClose={() => setReverse(false)}
              onDone={(msg) => {
                setReverse(false);
                toast('success', msg);
                void search(q || initial);
              }}
            />
          )}
        </>
      )}
    </>
  );
}

// ─── Sellers ──────────────────────────────────────────────────────────────

function Sellers({ token, toast, onUser, isSuper }: { token: string; toast: ToastFn; onUser: (q: string) => void; isSuper: boolean }) {
  const [q, setQ] = useState('');
  const [term, setTerm] = useState('');
  const [all, setAll] = useState(false);
  const [page, setPage] = useState(1);
  const [data, setData] = useState<(Paged<SellerRow> & { coins_per_inr: number }) | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [settle, setSettle] = useState<SellerRow | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setErr(null);
    try {
      const p = new URLSearchParams({ page: String(page) });
      if (term) p.set('q', term);
      if (all) p.set('all', 'true');
      const r = await ccApi<{ data: Paged<SellerRow> & { coins_per_inr: number } }>(`/admin/cash-card/sellers?${p}`, token);
      setData(r.data);
    } catch (e) {
      setErr(errorText(e, 'Could not load sellers'));
    } finally {
      setLoading(false);
    }
  }, [token, page, term, all]);
  useEffect(() => void load(), [load]);

  return (
    <Section
      title="Seller cash cards"
      subtitle={`Users send cash cards to sellers. Settle turns a seller's card into coins in their wallet${data ? ` (${coinsText(data.coins_per_inr)} coins per ₹1)` : ''}. Seller cards never expire.`}
    >
      <div className="cc-row" style={{ padding: '0 20px 12px' }}>
        <div style={{ flex: 1, minWidth: 220 }}>
          <SearchBox value={q} onChange={setQ} onEnter={() => { setPage(1); setTerm(q.trim()); }} placeholder="Seller display ID or name" />
        </div>
        <label className="cc-row cc-muted">
          <Switch label="Show sellers with ₹0" checked={all} onChange={(v) => { setPage(1); setAll(v); }} /> Show sellers with ₹0
        </label>
      </div>
      {err && <div className="cp-alert">{err}</div>}
      <div className="cp-table-wrap">
        <table className="cp-table">
          <thead>
            <tr>
              <th className="cp-th">Seller</th>
              <th className="cp-th">Balance</th>
              <th className="cp-th">Worth</th>
              <th className="cp-th">Received (all)</th>
              <th className="cp-th">Settled (all)</th>
              <th className="cp-th" />
            </tr>
          </thead>
          <tbody>
            {loading && !data ? (
              <SkeletonRows cols={6} rows={4} />
            ) : !data || data.items.length === 0 ? (
              <EmptyRow cols={6} title="No seller holds cash cards" hint="When a user sends a card to a seller it shows here." />
            ) : (
              data.items.map((r) => (
                <tr key={r.seller?.id}>
                  <td className="cp-td">
                    <button type="button" className="cp-btn cp-btn-ghost" onClick={() => r.seller && onUser(String(r.seller.id))}><Who p={r.seller} /></button>
                  </td>
                  <td className="cp-td"><b>{rs(r.balance_paise)}</b></td>
                  <td className="cp-td">{coinsText(r.balance_coins)} coins</td>
                  <td className="cp-td">{rs(r.received_paise)}<div className="cc-muted">{r.last_received_at ? relativeTime(r.last_received_at) : '—'}</div></td>
                  <td className="cp-td">{rs(r.settled_paise)}<div className="cc-muted">{r.last_settled_at ? relativeTime(r.last_settled_at) : 'never'}</div></td>
                  <td className="cp-td">
                    <button type="button" className="cp-btn cp-btn-primary" disabled={r.balance_paise <= 0} onClick={() => setSettle(r)}>Settle…</button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      {data && data.total > 0 && (
        <Pager page={data.page} totalPages={data.total_pages} total={data.total} limit={data.limit} loading={loading} limits={[25]} onPage={setPage} onLimit={() => undefined} />
      )}
      {settle?.seller && (
        <MoneyModal
          token={token}
          mode="settle"
          target={settle.seller}
          startAmount={settle.balance_paise}
          isSuper={isSuper}
          onClose={() => setSettle(null)}
          onDone={(msg) => {
            setSettle(null);
            toast('success', msg);
            void load();
          }}
        />
      )}
    </Section>
  );
}

// ─── Ledger (history) ─────────────────────────────────────────────────────

function LedgerTable({ items, loading, onUser, onRecharge }: { items: LedgerItem[]; loading: boolean; onUser?: (q: string) => void; onRecharge?: (q: string) => void }) {
  return (
    <div className="cp-table-wrap">
      <table className="cp-table">
        <thead>
          <tr>
            <th className="cp-th">When</th>
            <th className="cp-th">Kind</th>
            <th className="cp-th">Person</th>
            <th className="cp-th">Amount</th>
            <th className="cp-th">Balance after</th>
            <th className="cp-th">Details</th>
          </tr>
        </thead>
        <tbody>
          {loading && items.length === 0 ? (
            <SkeletonRows cols={6} rows={5} />
          ) : items.length === 0 ? (
            <EmptyRow cols={6} title="No history" hint="Nothing matches." />
          ) : (
            items.map((r) => (
              <tr key={r.id}>
                <td className="cp-td" title={r.created_at}>{formatDate(r.created_at)}</td>
                <td className="cp-td"><KindBadge kind={r.kind} />{r.level ? <span className="cc-muted"> L{r.level}</span> : null}</td>
                <td className="cp-td">
                  {onUser && r.user ? (
                    <button type="button" className="cp-btn cp-btn-ghost" onClick={() => onUser(String(r.user!.id))}><Who p={r.user} /></button>
                  ) : (
                    <Who p={r.user} />
                  )}
                </td>
                <td className="cp-td"><Amount paise={r.amount_paise} /></td>
                <td className="cp-td">{rs(r.balance_after_paise)}</td>
                <td className="cp-td">
                  <div className="cc-muted">
                    {r.other_user && <>{r.kind === 'EARN' ? 'Payer' : r.kind === 'FROM_USER' ? 'From' : 'To'}: {r.other_user.name} ({r.other_user.display_id}) </>}
                    {r.coins != null && <>· {coinsText(r.coins)} coins </>}
                    {r.admin && <>· by {r.admin.name} </>}
                    {r.reason && <>· “{r.reason}” </>}
                    {r.source_id && onRecharge && (
                      <button type="button" className="cp-btn cp-btn-ghost" style={{ padding: '0 4px' }} onClick={() => onRecharge(`src:${r.source_id}`)}>
                        recharge #{r.source_id}
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}

type LedgerFilters = { user_id: string; other_user_id: string; source_id: string; kind: string; admin_only: boolean; from: string; to: string };
const NO_FILTERS: LedgerFilters = { user_id: '', other_user_id: '', source_id: '', kind: '', admin_only: false, from: '', to: '' };

function LedgerPanel({
  token,
  toast,
  fixed,
  withFilters,
  onUser,
  onRecharge,
  title = 'History',
}: {
  token: string;
  toast: ToastFn;
  fixed?: Partial<Record<'user_id', string>>;
  withFilters?: boolean;
  onUser?: (q: string) => void;
  onRecharge?: (q: string) => void;
  title?: string;
}) {
  const [draft, setDraft] = useState<LedgerFilters>(NO_FILTERS);
  const [filters, setFilters] = useState<LedgerFilters>(NO_FILTERS);
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(25);
  const [data, setData] = useState<Paged<LedgerItem> | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const params = useMemo(() => {
    const p = new URLSearchParams();
    const f = { ...filters, ...fixed };
    if (f.user_id) p.set('user_id', f.user_id);
    if (f.other_user_id) p.set('other_user_id', f.other_user_id);
    if (f.source_id) p.set('source_id', f.source_id);
    if (f.kind) p.set('kind', f.kind);
    if (f.admin_only) p.set('admin_only', 'true');
    if (f.from) p.set('from', istDayToIso(f.from));
    if (f.to) p.set('to', istDayToIso(f.to, 1));
    return p;
  }, [filters, fixed]);

  const load = useCallback(async () => {
    setLoading(true);
    setErr(null);
    try {
      const p = new URLSearchParams(params);
      p.set('page', String(page));
      p.set('limit', String(limit));
      const r = await ccApi<{ data: Paged<LedgerItem> }>(`/admin/cash-card/ledger?${p}`, token);
      setData(r.data);
    } catch (e) {
      setErr(errorText(e, 'Could not load history'));
    } finally {
      setLoading(false);
    }
  }, [token, params, page, limit]);
  useEffect(() => void load(), [load]);

  async function exportCsv() {
    setExporting(true);
    try {
      const r = await ccApi<{ data: { csv: string; rows: number; capped: boolean } }>(`/admin/cash-card/ledger/export?${params}`, token);
      await downloadCsv(r.data.csv, `cash-card-history-${new Date().toISOString().slice(0, 10)}.csv`);
      toast('success', r.data.capped ? `Downloaded the newest ${r.data.rows} rows (limit). Narrow the dates for the rest.` : `Downloaded ${r.data.rows} rows.`);
    } catch (e) {
      toast('error', errorText(e, 'Export failed'));
    } finally {
      setExporting(false);
    }
  }

  const set = (k: keyof LedgerFilters, v: string | boolean) => setDraft((d) => ({ ...d, [k]: v }));
  const apply = () => {
    setPage(1);
    setFilters(draft);
  };
  return (
    <Section
      title={title}
      actions={
        <button type="button" className="cp-btn cp-btn-soft" disabled={exporting} onClick={() => void exportCsv()}>
          {exporting ? 'Exporting…' : 'Export CSV'}
        </button>
      }
    >
      {withFilters && (
        <form
          className="cc-filters"
          onSubmit={(e) => {
            e.preventDefault();
            apply();
          }}
        >
          <Field label="User id">
            <input value={draft.user_id} onChange={(e) => set('user_id', e.target.value.replace(/\D/g, ''))} placeholder="Internal id" />
          </Field>
          <Field label="Other user id">
            <input value={draft.other_user_id} onChange={(e) => set('other_user_id', e.target.value.replace(/\D/g, ''))} placeholder="Payer / seller" />
          </Field>
          <Field label="Recharge #">
            <input value={draft.source_id} onChange={(e) => set('source_id', e.target.value.replace(/\D/g, ''))} />
          </Field>
          <Field label="Kind">
            <select value={draft.kind} onChange={(e) => set('kind', e.target.value)}>
              <option value="">All</option>
              {KINDS.map((k) => (
                <option key={k} value={k}>{KIND_LABEL[k]}</option>
              ))}
            </select>
          </Field>
          <Field label="From (IST)">
            <input type="date" value={draft.from} onChange={(e) => set('from', e.target.value)} />
          </Field>
          <Field label="To (IST)">
            <input type="date" value={draft.to} onChange={(e) => set('to', e.target.value)} />
          </Field>
          <Field label="Admin actions only">
            <Switch label="Admin actions only" checked={draft.admin_only} onChange={(v) => set('admin_only', v)} />
          </Field>
          <div className="cc-row" style={{ alignSelf: 'end' }}>
            <button type="submit" className="cp-btn cp-btn-primary">Apply</button>
            <button
              type="button"
              className="cp-btn cp-btn-ghost"
              onClick={() => {
                setDraft(NO_FILTERS);
                setFilters(NO_FILTERS);
                setPage(1);
              }}
            >
              Reset
            </button>
          </div>
        </form>
      )}
      {err && <div className="cp-alert">{err}</div>}
      <LedgerTable items={data?.items ?? []} loading={loading} onUser={onUser} onRecharge={onRecharge} />
      {data && data.total > 0 && (
        <Pager
          page={data.page}
          totalPages={data.total_pages}
          total={data.total}
          limit={data.limit}
          loading={loading}
          limits={[25, 50, 100]}
          onPage={setPage}
          onLimit={(l) => {
            setPage(1);
            setLimit(l);
          }}
        />
      )}
    </Section>
  );
}

// ─── Settings (superadmin) ────────────────────────────────────────────────

const SETTING_FIELDS: { key: keyof Settings; label: string; hint: string; step?: string }[] = [
  { key: 'cash_card_paid_levels', label: 'Paid levels', hint: 'How many levels above the payer earn (1–10). Plan: 8.' },
  { key: 'cash_card_level1_pct', label: 'Level 1 %', hint: 'Share for the person who invited. Plan: 2.', step: '0.01' },
  { key: 'cash_card_other_pct', label: 'Levels 2+ %', hint: 'Share for each higher level. Plan: 1.', step: '0.01' },
  { key: 'cash_card_valid_days', label: 'Card valid days', hint: 'Clock starts with a user’s first card; at the end the whole balance goes to ₹0.' },
  { key: 'cash_card_seller_coins_per_inr', label: 'Seller coins per ₹1', hint: 'Seller transfer → ₹ value, and settle rate. 5M coins = ₹100 → 50,000.' },
  { key: 'cash_card_redeem_min_inr', label: 'Redeem minimum ₹', hint: 'Smallest balance a user can redeem for coins.' },
  { key: 'cash_card_seller_min_inr', label: 'Send to seller minimum ₹', hint: 'Smallest amount a user can send to a seller.' },
  { key: 'cash_card_admin_big_inr', label: 'Big amount limit ₹', hint: 'Fixes and settles above this need the superadmin.' },
];
const SETTING_LABEL: Record<string, string> = {
  cash_card_enabled: 'Switch',
  cash_card_start_at: 'Start date',
  ...Object.fromEntries(SETTING_FIELDS.map((f) => [f.key, f.label])),
};
const showValue = (k: string, v: unknown) =>
  k === 'cash_card_enabled' ? (v ? 'On' : 'Off') : k === 'cash_card_start_at' ? (v ? formatDate(String(v)) : '—') : String(v ?? '—');

function SettingsPanel({ token, toast }: { token: string; toast: ToastFn }) {
  const [saved, setSaved] = useState<Settings | null>(null);
  const [form, setForm] = useState<Settings | null>(null);
  const [startInput, setStartInput] = useState('');
  const [log, setLog] = useState<SettingsLog[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const { confirm, confirmNode } = useConfirm();

  const take = (d: { settings: Settings; log: SettingsLog[] }) => {
    setSaved(d.settings);
    setForm(d.settings);
    setStartInput(isoToIstInput(d.settings.cash_card_start_at));
    setLog(d.log);
  };
  const load = useCallback(async () => {
    setErr(null);
    try {
      const r = await ccApi<{ data: { settings: Settings; log: SettingsLog[] } }>('/admin/cash-card/settings', token);
      take(r.data);
    } catch (e) {
      setErr(errorText(e, 'Could not load settings'));
    }
  }, [token]);
  useEffect(() => void load(), [load]);

  if (!form || !saved) return err ? <div className="cp-alert is-flush">{err}</div> : <div className="cc-muted">Loading…</div>;

  const next: Settings = { ...form, cash_card_start_at: istInputToIso(startInput) };
  const changes = (Object.keys(next) as (keyof Settings)[]).filter((k) => String(next[k] ?? '') !== String(saved[k] ?? ''));
  const totalPct = Number(next.cash_card_level1_pct) + Number(next.cash_card_other_pct) * Math.max(0, Number(next.cash_card_paid_levels) - 1);
  const startLocked = saved.cash_card_enabled;

  function save() {
    confirm({
      title: 'Save cash card settings?',
      tone: next.cash_card_enabled && !saved!.cash_card_enabled ? 'success' : 'primary',
      confirmLabel: 'Save',
      message: (
        <div className="cc-steps">
          <dl className="cc-kv">
            {changes.map((k) => (
              <FragmentKV key={k} k={SETTING_LABEL[k] ?? k} v={`${showValue(k, saved![k])} → ${showValue(k, next[k])}`} />
            ))}
          </dl>
          {next.cash_card_enabled && !saved!.cash_card_enabled && (
            <div className="cc-note">Turning on: recharges made after the start date start paying uplines within a minute. Older recharges never pay.</div>
          )}
        </div>
      ),
      onConfirm: async () => {
        const body = Object.fromEntries(changes.map((k) => [k, next[k]]));
        const r = await ccApi<{ data: { settings: Settings; log: SettingsLog[] } }>('/admin/cash-card/settings', token, {
          method: 'PUT',
          body: JSON.stringify({ settings: body }),
        });
        take(r.data);
        toast('success', 'Settings saved');
      },
    });
  }

  return (
    <>
      <Section
        title="Settings"
        subtitle="Changes apply within a minute. Every change is kept in the log below."
        actions={
          <>
            <button type="button" className="cp-btn cp-btn-ghost" disabled={changes.length === 0} onClick={() => take({ settings: saved, log })}>Undo</button>
            <button type="button" className="cp-btn cp-btn-primary" disabled={changes.length === 0} onClick={save}>Save</button>
          </>
        }
      >
        <div className="cc-steps">
          <div className="cp-toggle-row">
            <div>
              <div className="cp-toggle-title">Cash card</div>
              <div className={`cp-toggle-hint ${form.cash_card_enabled ? 'tone-green' : 'tone-red'}`}>
                {form.cash_card_enabled ? 'On — recharges pay uplines' : 'Off — nothing new is paid; users keep and can use what they hold'}
              </div>
            </div>
            <Switch label="Cash card enabled" checked={form.cash_card_enabled} onChange={(v) => setForm({ ...form, cash_card_enabled: v })} />
          </div>
          <div className="cp-form-grid">
            <Field
              label="Start date (IST)"
              wide
              hint={startLocked ? 'Locked while the switch is on. Turn it off and save first to change it.' : 'Only recharges made after this time pay uplines. Every accepted invite (old and new) is in the tree. Needed before switching on.'}
            >
              <input type="datetime-local" value={startInput} disabled={startLocked} onChange={(e) => setStartInput(e.target.value)} />
            </Field>
            {SETTING_FIELDS.map((f) => (
              <Field key={f.key} label={f.label} hint={f.hint}>
                <input
                  type="number"
                  step={f.step ?? '1'}
                  min={0}
                  value={String(form[f.key] ?? '')}
                  onChange={(e) => setForm({ ...form, [f.key]: e.target.value === '' ? '' : Number(e.target.value) } as Settings)}
                />
              </Field>
            ))}
          </div>
          <div className={totalPct > 20 ? 'cp-alert' : 'cc-note'}>
            All paid levels together: <b>{Number.isFinite(totalPct) ? totalPct.toFixed(2) : '—'}%</b> of each recharge{totalPct > 20 ? ' — above the 20% limit, it will not save.' : '.'}
          </div>
        </div>
      </Section>
      <Section title="Change log" subtitle="Last 20 changes.">
        <div className="cp-table-wrap">
          <table className="cp-table">
            <thead>
              <tr>
                <th className="cp-th">When</th>
                <th className="cp-th">Who</th>
                <th className="cp-th">What changed</th>
              </tr>
            </thead>
            <tbody>
              {log.length === 0 ? (
                <EmptyRow cols={3} title="No changes yet" hint="Saved changes show here." />
              ) : (
                log.map((l) => {
                  const keys = Object.keys(l.after).filter((k) => String((l.after as Record<string, unknown>)[k] ?? '') !== String((l.before as Record<string, unknown>)[k] ?? ''));
                  return (
                    <tr key={l.id}>
                      <td className="cp-td">{formatDate(l.created_at)}</td>
                      <td className="cp-td"><Who p={l.admin} /></td>
                      <td className="cp-td">
                        {keys.length === 0
                          ? <span className="cc-muted">No change</span>
                          : keys.map((k) => (
                              <div key={k}>
                                {SETTING_LABEL[k] ?? k}: {showValue(k, (l.before as Record<string, unknown>)[k])} → <b>{showValue(k, (l.after as Record<string, unknown>)[k])}</b>
                              </div>
                            ))}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </Section>
      {confirmNode}
    </>
  );
}
