'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useAdminAuth } from '@/hooks/useAdminAuth';
import { Field, Kpi, PageHeader, Switch, useConfirm } from '@/components/admin-ui';

/**
 * Recharge Rewards — first recharge of Rs X+ gives a free frame (once per user), every single recharge
 * of Rs Y+ gives a free entry bar (video). Razorpay and coin-seller recharges count; a recharge that
 * turned into SVIP gives nothing. A refund takes the days back.
 */

type Settings = {
  recharge_reward_enabled: boolean;
  recharge_reward_start_at: string | null;
  recharge_reward_first_min_inr: number;
  recharge_reward_first_frame_id: number | null;
  recharge_reward_first_days: number;
  recharge_reward_big_min_inr: number;
  recharge_reward_big_entry_bar_id: number | null;
  recharge_reward_big_days: number;
  recharge_reward_seller_coins_per_inr: number;
};
type Config = { settings: Settings; counts: Record<string, number> };
type Opt = { id: number; name: string; is_active: boolean; category?: string | null; svip_level?: number };

/** Frames from their own system can't be given (the backend refuses them too). */
const NOT_GIVABLE_FRAMES = new Set(['rocket', 'rank', 'special', 'svip', 'role', 'relationship', 'private']);

export default function RechargeRewardsPage() {
  const { token } = useAdminAuth();
  const { confirm, confirmNode } = useConfirm();
  const [data, setData] = useState<Config | null>(null);
  const [form, setForm] = useState<Record<keyof Settings, string> | null>(null);
  const [enabled, setEnabled] = useState(false);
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
    setEnabled(c.settings.recharge_reward_enabled);
    setForm(Object.fromEntries(Object.entries(c.settings).map(([k, v]) => [k, v == null ? '' : String(v)])) as any);
  };

  useEffect(() => {
    if (!token) return;
    api<{ data: Config }>('/admin/recharge-rewards', token)
      .then((r) => apply(r.data))
      .catch((e) => flash(false, String(e?.message ?? e)));
    api<{ data?: { frames: Opt[] } }>('/admin/frames', token)
      .then((r) => setFrames((r.data?.frames ?? []).filter((f) => f.is_active && !NOT_GIVABLE_FRAMES.has((f.category ?? '').toLowerCase()))))
      .catch(() => setFrames([]));
    api<{ data?: { entry_bars: Opt[] } }>('/admin/entry-bars', token)
      .then((r) => setBars((r.data?.entry_bars ?? []).filter((b) => b.is_active && !(b.svip_level ?? 0))))
      .catch(() => setBars([]));
  }, [token, flash]);

  async function doSave() {
    if (!form) return;
    setBusy(true);
    try {
      const res = await api<{ data: Config }>('/admin/recharge-rewards', token!, {
        method: 'PUT',
        body: JSON.stringify({ settings: { ...form, recharge_reward_enabled: enabled } }),
      });
      apply(res.data);
      flash(true, 'Saved.');
    } catch (e: any) {
      flash(false, `Save failed: ${e?.message ?? e}`);
    } finally {
      setBusy(false);
    }
  }

  function save() {
    if (enabled && !data?.settings.recharge_reward_enabled) {
      confirm({
        title: 'Turn on Recharge Rewards?',
        message: 'Only recharges from now on earn rewards. People who recharged before today never get the first-recharge frame.',
        confirmLabel: 'Turn on',
        onConfirm: doSave,
      });
      return;
    }
    void doSave();
  }

  const set = (k: keyof Settings) => (e: { target: { value: string } }) => setForm((f) => (f ? { ...f, [k]: e.target.value } : f));
  const c = data?.counts ?? {};
  const start = data?.settings.recharge_reward_start_at;

  return (
    <main className="cp-page">
      <PageHeader
        title="Recharge Rewards"
        subtitle="Free items that make people want to recharge. Razorpay and coin-seller recharges both count; a recharge that became SVIP gives nothing (SVIP has its own perks). A refunded Razorpay payment loses its reward days (after “Sync with Razorpay” on the Recharges page)."
      />
      {msg && <div className={`cp-alert is-flush ${msg.ok ? 'is-success' : ''}`} style={{ marginBottom: 14 }}>{msg.text}</div>}

      <div className="cp-kpis">
        <Kpi label="Rewarded" value={data ? (c.granted ?? 0) : '…'} sub="Recharges" tone="green" />
        <Kpi label="No reward" value={data ? (c.none ?? 0) : '…'} sub="Too small / already had it" />
        <Kpi label="Became SVIP" value={data ? (c.svip ?? 0) : '…'} />
        <Kpi label="Taken back" value={data ? (c.revoked ?? 0) : '…'} sub="Refunds" tone="red" />
      </div>

      <section className="cp-card">
        <div className="cp-card-head">
          <div>
            <h2>Settings</h2>
            <p>{start ? `Counting recharges since ${new Date(start).toLocaleString()}.` : 'Not started yet.'}</p>
          </div>
          <div className="cp-actions">
            <button type="button" className="cp-btn cp-btn-primary" onClick={save} disabled={busy || !form}>
              {busy ? 'Working…' : 'Save'}
            </button>
          </div>
        </div>
        <div className="cp-card-body">
          <div className="cp-toggle-row">
            <div>
              <div className="cp-toggle-title">Recharge Rewards</div>
              <div className={`cp-toggle-hint ${enabled ? 'tone-green' : 'tone-red'}`}>
                {enabled ? 'On — new recharges earn rewards, the app shows the offers' : 'Off — nothing is given, the app hides the offers'}
              </div>
            </div>
            <Switch label="Recharge Rewards enabled" checked={enabled} onChange={setEnabled} />
          </div>
          {form && (
            <>
              <h3 style={{ margin: '18px 0 8px' }}>First recharge → free frame (once per user)</h3>
              <div className="cp-form-grid">
                <Field label="Frame" hint="Empty = no first-recharge reward.">
                  <select value={form.recharge_reward_first_frame_id} onChange={set('recharge_reward_first_frame_id')}>
                    <option value="">None</option>
                    {frames.map((f) => (
                      <option key={f.id} value={f.id}>{f.name}</option>
                    ))}
                  </select>
                </Field>
                <Field label="Minimum recharge (Rs)">
                  <input type="number" min={1} value={form.recharge_reward_first_min_inr} onChange={set('recharge_reward_first_min_inr')} />
                </Field>
                <Field label="Days">
                  <input type="number" min={1} max={365} value={form.recharge_reward_first_days} onChange={set('recharge_reward_first_days')} />
                </Field>
              </div>

              <h3 style={{ margin: '18px 0 8px' }}>Big recharge → free entry video (every time)</h3>
              <div className="cp-form-grid">
                <Field label="Entry bar" hint="Empty = no big-recharge reward. SVIP bars can't be given.">
                  <select value={form.recharge_reward_big_entry_bar_id} onChange={set('recharge_reward_big_entry_bar_id')}>
                    <option value="">None</option>
                    {bars.map((b) => (
                      <option key={b.id} value={b.id}>{b.name}</option>
                    ))}
                  </select>
                </Field>
                <Field label="Minimum single recharge (Rs)">
                  <input type="number" min={1} value={form.recharge_reward_big_min_inr} onChange={set('recharge_reward_big_min_inr')} />
                </Field>
                <Field label="Days" hint="Each qualifying recharge adds these days.">
                  <input type="number" min={1} max={365} value={form.recharge_reward_big_days} onChange={set('recharge_reward_big_days')} />
                </Field>
              </div>

              <h3 style={{ margin: '18px 0 8px' }}>Coin seller recharges</h3>
              <div className="cp-form-grid">
                <Field label="Coins per Rs 1" hint="50000 = 5M coins count as Rs 100.">
                  <input type="number" min={1} value={form.recharge_reward_seller_coins_per_inr} onChange={set('recharge_reward_seller_coins_per_inr')} />
                </Field>
              </div>
            </>
          )}
        </div>
      </section>
      {confirmNode}
    </main>
  );
}
