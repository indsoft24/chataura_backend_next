'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useAdminAuth } from '@/hooks/useAdminAuth';
import FileUploadInput from '@/app/components/FileUploadInput';
import { Field, Kpi, PageHeader, Switch, useConfirm } from '@/components/admin-ui';

/**
 * In-app popups — shown when the app opens. A recharge offer sells "offer" coin packages (made on the
 * Coin Packages page with audience "Offer") that can carry free frame / entry bar days; a picture popup
 * opens an app screen. How often anyone sees one is set at the top.
 */

type Settings = {
  app_popups_enabled: boolean;
  popup_cooldown_minutes: number;
  popup_max_per_day: number;
  popup_low_balance_coins: number;
  popup_pause_after_purchase_hours: number;
};
type Item = { type: 'frame' | 'entry_bar'; id: number; days: number };
type OfferPkg = { id: number; coins: number; price: number; original_price: number | null; is_active: boolean; per_user_limit: number; items: Item[]; sold: number };
type Popup = {
  id: number; title: string; type: 'recharge_offer' | 'image'; image_url: string | null; package_ids: number[];
  action_target: string | null; audience: string; starts_at: string | null; ends_at: string | null;
  priority: number; is_active: boolean; views: number;
};
type Config = { settings: Settings; popups: Popup[]; offer_packages: OfferPkg[] };
type Opt = { id: number; name: string; is_active: boolean; category?: string | null; svip_level?: number };

const NOT_GIVABLE_FRAMES = new Set(['rocket', 'rank', 'special', 'svip', 'role', 'relationship', 'private']);
const AUDIENCES: Record<string, string> = {
  all: 'Everyone',
  low_balance: 'Low balance',
  never_recharged: 'Never recharged',
  recharged: 'Recharged before',
};
/** Screens the app can open from a picture popup (keep in step with AppPopupDialog on Android). */
const TARGETS: Record<string, string> = {
  recharge: 'Recharge',
  svip: 'SVIP Center',
  invite: 'Invite friends',
  earn: 'Earn Coins',
  rewards: 'Rewards / check-in',
  gold_mine: 'Gold Mine',
  cash_card: 'Cash Card',
};

type Draft = {
  id?: number; title: string; type: 'recharge_offer' | 'image'; image_url: string; package_ids: number[];
  action_target: string; audience: string; starts_at: string; ends_at: string; priority: string; is_active: boolean;
};
const NEW_DRAFT: Draft = {
  title: '', type: 'recharge_offer', image_url: '', package_ids: [], action_target: 'recharge', audience: 'all',
  starts_at: '', ends_at: '', priority: '0', is_active: false,
};
/** ISO → value for <input type="datetime-local"> in the browser's time zone. */
const toLocal = (iso: string | null) => (iso ? new Date(new Date(iso).getTime() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '');
const fromLocal = (v: string) => (v ? new Date(v).toISOString() : null);

export default function PopupsPage() {
  const { token } = useAdminAuth();
  const { confirm, confirmNode } = useConfirm();
  const [data, setData] = useState<Config | null>(null);
  const [form, setForm] = useState<Record<string, string> | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [pkgEdit, setPkgEdit] = useState<{ id: number; limit: string; items: Item[] } | null>(null);
  const [frames, setFrames] = useState<Opt[]>([]);
  const [bars, setBars] = useState<Opt[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const flash = useCallback((ok: boolean, text: string) => {
    setMsg({ ok, text });
    setTimeout(() => setMsg(null), 5000);
  }, []);

  const apply = (c: Config) => {
    setData(c);
    setEnabled(c.settings.app_popups_enabled);
    setForm(Object.fromEntries(Object.entries(c.settings).map(([k, v]) => [k, String(v)])));
  };

  useEffect(() => {
    if (!token) return;
    api<{ data: Config }>('/admin/popups', token).then((r) => apply(r.data)).catch((e) => flash(false, String(e?.message ?? e)));
    api<{ data?: { frames: Opt[] } }>('/admin/frames', token)
      .then((r) => setFrames((r.data?.frames ?? []).filter((f) => f.is_active && !NOT_GIVABLE_FRAMES.has((f.category ?? '').toLowerCase()))))
      .catch(() => setFrames([]));
    api<{ data?: { entry_bars: Opt[] } }>('/admin/entry-bars', token)
      .then((r) => setBars((r.data?.entry_bars ?? []).filter((b) => b.is_active && !(b.svip_level ?? 0))))
      .catch(() => setBars([]));
  }, [token, flash]);

  async function run(path: string, method: string, body?: unknown, ok = 'Saved.') {
    setBusy(true);
    try {
      const res = await api<{ data: Config }>(path, token!, { method, body: body === undefined ? undefined : JSON.stringify(body) });
      apply(res.data);
      flash(true, ok);
      return true;
    } catch (e: any) {
      flash(false, `Failed: ${e?.message ?? e}`);
      return false;
    } finally {
      setBusy(false);
    }
  }

  const saveSettings = () => run('/admin/popups/settings', 'PUT', { settings: { ...form, app_popups_enabled: enabled } });

  async function savePopup() {
    if (!draft) return;
    const body = {
      ...draft,
      priority: Number(draft.priority),
      starts_at: fromLocal(draft.starts_at),
      ends_at: fromLocal(draft.ends_at),
    };
    if (await run(draft.id ? `/admin/popups/${draft.id}` : '/admin/popups', draft.id ? 'PUT' : 'POST', body)) setDraft(null);
  }

  async function savePkg() {
    if (!pkgEdit) return;
    if (await run(`/admin/popups/offer-packages/${pkgEdit.id}`, 'PUT', { per_user_limit: Number(pkgEdit.limit), items: pkgEdit.items })) setPkgEdit(null);
  }

  const itemName = (i: Item) =>
    (i.type === 'frame' ? frames : bars).find((x) => x.id === i.id)?.name ?? `${i.type === 'frame' ? 'Frame' : 'Entry bar'} #${i.id}`;
  const pkgLabel = (p: OfferPkg) => `#${p.id} · ${p.coins.toLocaleString('en-IN')} coins · Rs ${p.price}${p.original_price ? ` (was ${p.original_price})` : ''}`;
  const set = (k: string) => (e: { target: { value: string } }) => setForm((f) => (f ? { ...f, [k]: e.target.value } : f));
  const live = data?.popups.filter((p) => p.is_active).length ?? 0;

  return (
    <main className="cp-page">
      <PageHeader
        title="In-app Popups"
        subtitle="A popup when the app opens: a recharge offer or a picture. Make offer packages on the Coin Packages page with audience “Offer” — they never show in the normal recharge list."
      />
      {msg && <div className={`cp-alert is-flush ${msg.ok ? 'is-success' : ''}`} style={{ marginBottom: 14 }}>{msg.text}</div>}

      <div className="cp-kpis">
        <Kpi label="Live popups" value={data ? live : '…'} tone="green" />
        <Kpi label="Times shown" value={data ? data.popups.reduce((a, p) => a + p.views, 0) : '…'} />
        <Kpi label="Offers sold" value={data ? data.offer_packages.reduce((a, p) => a + p.sold, 0) : '…'} />
      </div>

      <section className="cp-card">
        <div className="cp-card-head">
          <div>
            <h2>How often</h2>
            <p>Applies to every popup together. The highest priority popup that fits the user is shown.</p>
          </div>
          <div className="cp-actions">
            <button type="button" className="cp-btn cp-btn-primary" onClick={saveSettings} disabled={busy || !form}>Save</button>
          </div>
        </div>
        <div className="cp-card-body">
          <div className="cp-toggle-row">
            <div>
              <div className="cp-toggle-title">In-app popups</div>
              <div className={`cp-toggle-hint ${enabled ? 'tone-green' : 'tone-red'}`}>{enabled ? 'On — users see popups' : 'Off — nobody sees a popup'}</div>
            </div>
            <Switch label="In-app popups enabled" checked={enabled} onChange={setEnabled} />
          </div>
          {form && (
            <div className="cp-form-grid">
              <Field label="Wait after a popup (minutes)" hint="Closed or not, no other popup for this long.">
                <input type="number" min={0} value={form.popup_cooldown_minutes} onChange={set('popup_cooldown_minutes')} />
              </Field>
              <Field label="Most per day" hint="Per user, counted by India day.">
                <input type="number" min={0} max={50} value={form.popup_max_per_day} onChange={set('popup_max_per_day')} />
              </Field>
              <Field label="Low balance below (coins)" hint="For “Low balance” popups. 5000000 = Rs 100.">
                <input type="number" min={0} value={form.popup_low_balance_coins} onChange={set('popup_low_balance_coins')} />
              </Field>
              <Field label="No offers after a recharge (hours)" hint="A user who just paid is not asked again.">
                <input type="number" min={0} value={form.popup_pause_after_purchase_hours} onChange={set('popup_pause_after_purchase_hours')} />
              </Field>
            </div>
          )}
        </div>
      </section>

      <section className="cp-card">
        <div className="cp-card-head">
          <div>
            <h2>Offer packages</h2>
            <p>Free items given after payment (within a minute) and how many times one user may buy it.</p>
          </div>
        </div>
        <div className="cp-card-body">
          {data && data.offer_packages.length === 0 && <p>No offer packages yet. Add one on Coin Packages with audience “Offer”.</p>}
          <table className="cp-table">
            <tbody>
              {data?.offer_packages.map((p) => (
                <tr key={p.id}>
                  <td>{pkgLabel(p)}{!p.is_active && <span className="cp-badge"> off</span>}</td>
                  <td>{p.items.length ? p.items.map((i) => `${itemName(i)} ${i.days}d`).join(', ') : 'No free items'}</td>
                  <td>Limit {p.per_user_limit} · sold {p.sold}</td>
                  <td>
                    <button type="button" className="cp-btn cp-btn-ghost" onClick={() => setPkgEdit({ id: p.id, limit: String(p.per_user_limit), items: p.items })}>Edit</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {pkgEdit && (
            <div style={{ marginTop: 14 }}>
              <h3 style={{ margin: '0 0 8px' }}>Package #{pkgEdit.id}</h3>
              <div className="cp-form-grid">
                <Field label="Times one user can buy">
                  <input type="number" min={1} max={100} value={pkgEdit.limit} onChange={(e) => setPkgEdit({ ...pkgEdit, limit: e.target.value })} />
                </Field>
              </div>
              {pkgEdit.items.map((it, idx) => {
                const upd = (patch: Partial<Item>) => setPkgEdit({ ...pkgEdit, items: pkgEdit.items.map((x, j) => (j === idx ? { ...x, ...patch } : x)) });
                return (
                  <div className="cp-form-grid" key={idx}>
                    <Field label="Item">
                      <select value={it.type} onChange={(e) => upd({ type: e.target.value as Item['type'], id: 0 })}>
                        <option value="frame">Frame</option>
                        <option value="entry_bar">Entry bar</option>
                      </select>
                    </Field>
                    <Field label="Which">
                      <select value={it.id || ''} onChange={(e) => upd({ id: Number(e.target.value) })}>
                        <option value="">Pick…</option>
                        {(it.type === 'frame' ? frames : bars).map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                      </select>
                    </Field>
                    <Field label="Days">
                      <input type="number" min={1} max={365} value={it.days} onChange={(e) => upd({ days: Number(e.target.value) })} />
                    </Field>
                    <button type="button" className="cp-btn cp-btn-ghost" onClick={() => setPkgEdit({ ...pkgEdit, items: pkgEdit.items.filter((_, j) => j !== idx) })}>Remove</button>
                  </div>
                );
              })}
              <div className="cp-actions" style={{ marginTop: 10 }}>
                <button type="button" className="cp-btn cp-btn-ghost" onClick={() => setPkgEdit({ ...pkgEdit, items: [...pkgEdit.items, { type: 'frame', id: 0, days: 7 }] })}>+ Add item</button>
                <button type="button" className="cp-btn cp-btn-ghost" onClick={() => setPkgEdit(null)}>Cancel</button>
                <button type="button" className="cp-btn cp-btn-primary" onClick={savePkg} disabled={busy}>Save package</button>
              </div>
            </div>
          )}
        </div>
      </section>

      <section className="cp-card">
        <div className="cp-card-head">
          <div>
            <h2>Popups</h2>
            <p>Only switched-on popups inside their dates are shown.</p>
          </div>
          <div className="cp-actions">
            <button type="button" className="cp-btn cp-btn-primary" onClick={() => setDraft({ ...NEW_DRAFT })}>New popup</button>
          </div>
        </div>
        <div className="cp-card-body">
          <table className="cp-table">
            <thead>
              <tr><th>Title</th><th>Type</th><th>Who</th><th>Dates</th><th>Priority</th><th>Shown</th><th /></tr>
            </thead>
            <tbody>
              {data?.popups.map((p) => (
                <tr key={p.id}>
                  <td>{p.title} {p.is_active ? <span className="cp-badge green">on</span> : <span className="cp-badge">off</span>}</td>
                  <td>{p.type === 'recharge_offer' ? `Offer (${p.package_ids.length})` : `Picture → ${TARGETS[p.action_target ?? ''] ?? '—'}`}</td>
                  <td>{AUDIENCES[p.audience] ?? p.audience}</td>
                  <td>{p.starts_at ? new Date(p.starts_at).toLocaleString() : 'now'} – {p.ends_at ? new Date(p.ends_at).toLocaleString() : 'no end'}</td>
                  <td>{p.priority}</td>
                  <td>{p.views}</td>
                  <td>
                    <button type="button" className="cp-btn cp-btn-ghost" onClick={() => setDraft({ ...p, image_url: p.image_url ?? '', action_target: p.action_target ?? 'recharge', starts_at: toLocal(p.starts_at), ends_at: toLocal(p.ends_at), priority: String(p.priority) })}>Edit</button>
                    <button type="button" className="cp-btn cp-btn-ghost" onClick={() => confirm({ title: `Delete “${p.title}”?`, message: 'It stops showing at once.', confirmLabel: 'Delete', onConfirm: async () => { await run(`/admin/popups/${p.id}`, 'DELETE', undefined, 'Deleted.'); } })}>Delete</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {draft && (
            <div style={{ marginTop: 14 }}>
              <h3 style={{ margin: '0 0 8px' }}>{draft.id ? `Edit popup #${draft.id}` : 'New popup'}</h3>
              <div className="cp-form-grid">
                <Field label="Title" hint="Shown at the top of an offer popup.">
                  <input maxLength={120} value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
                </Field>
                <Field label="Type">
                  <select value={draft.type} onChange={(e) => setDraft({ ...draft, type: e.target.value as Draft['type'] })}>
                    <option value="recharge_offer">Recharge offer</option>
                    <option value="image">Picture</option>
                  </select>
                </Field>
                <Field label="Who sees it">
                  <select value={draft.audience} onChange={(e) => setDraft({ ...draft, audience: e.target.value })}>
                    {Object.entries(AUDIENCES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                  </select>
                </Field>
                <Field label="Priority" hint="Higher shows first.">
                  <input type="number" value={draft.priority} onChange={(e) => setDraft({ ...draft, priority: e.target.value })} />
                </Field>
                <Field label="Starts" hint="Empty = now.">
                  <input type="datetime-local" value={draft.starts_at} onChange={(e) => setDraft({ ...draft, starts_at: e.target.value })} />
                </Field>
                <Field label="Ends" hint="Offers show a countdown to this time.">
                  <input type="datetime-local" value={draft.ends_at} onChange={(e) => setDraft({ ...draft, ends_at: e.target.value })} />
                </Field>
                {draft.type === 'image' && (
                  <Field label="Tap opens">
                    <select value={draft.action_target} onChange={(e) => setDraft({ ...draft, action_target: e.target.value })}>
                      {Object.entries(TARGETS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                    </select>
                  </Field>
                )}
              </div>
              {draft.type === 'recharge_offer' && (
                <Field label="Offer packages (up to 3, shown as buttons)" wide>
                  <div>
                    {data?.offer_packages.map((p) => (
                      <label key={p.id} style={{ display: 'block' }}>
                        <input
                          type="checkbox"
                          checked={draft.package_ids.includes(p.id)}
                          onChange={(e) =>
                            setDraft({ ...draft, package_ids: e.target.checked ? [...draft.package_ids, p.id].slice(0, 3) : draft.package_ids.filter((x) => x !== p.id) })
                          }
                        />{' '}
                        {pkgLabel(p)}
                      </label>
                    ))}
                  </div>
                </Field>
              )}
              <FileUploadInput
                label={draft.type === 'image' ? 'Picture (required)' : 'Header art (optional, e.g. “Rs 1 = 8 lakh coins”)'}
                value={draft.image_url}
                onChange={(url) => setDraft({ ...draft, image_url: url })}
                accept="image/*"
                placeholder="https://.../popup.webp"
                helpText={draft.type === 'image' ? 'Portrait 3:4 works best.' : 'Wide art, about 3:1.'}
              />
              <div className="cp-toggle-row">
                <div className="cp-toggle-title">Switched on</div>
                <Switch label="Active" checked={draft.is_active} onChange={(v) => setDraft({ ...draft, is_active: v })} />
              </div>
              <div className="cp-actions" style={{ marginTop: 10 }}>
                <button type="button" className="cp-btn cp-btn-ghost" onClick={() => setDraft(null)}>Cancel</button>
                <button type="button" className="cp-btn cp-btn-primary" onClick={savePopup} disabled={busy}>Save popup</button>
              </div>
            </div>
          )}
        </div>
      </section>
      {confirmNode}
    </main>
  );
}
