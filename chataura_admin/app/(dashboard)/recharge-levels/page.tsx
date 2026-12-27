'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useAdminAuth } from '@/hooks/useAdminAuth';
import { Field, PageHeader, Switch, useConfirm } from '@/components/admin-ui';
import { ItemPicker, PickItem } from '@/app/components/ItemPicker';

/**
 * Recharge Levels — money a user recharges (Razorpay + coin seller) adds up from the day this was
 * first switched on. Passing a level's amount gives its rewards for good: a frame and / or an entry bar.
 */

type Level = { level: number; min_inr: number | null; coins: number; frame_id: number | null; entry_bar_id: number | null; users: number };
type Config = { enabled: boolean; start_at: string | null; seller_coins_per_inr: number; levels: Level[] };
type Row = { level: number; min_inr: string; coins: string; frame_id: string; entry_bar_id: string; users: number };
type Opt = PickItem & { is_active: boolean; svip_level?: number };

/** Frames from their own system can't be given (the backend refuses them too). Private frames can. */
const NOT_GIVABLE_FRAMES = new Set(['rocket', 'rank', 'special', 'svip', 'role', 'relationship']);

export default function RechargeLevelsPage() {
  const { token } = useAdminAuth();
  const { confirm, confirmNode } = useConfirm();
  const [data, setData] = useState<Config | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [coins, setCoins] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [frames, setFrames] = useState<Opt[]>([]);
  const [bars, setBars] = useState<Opt[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const flash = useCallback((ok: boolean, text: string) => {
    setMsg({ ok, text });
    setTimeout(() => setMsg(null), 6000);
  }, []);

  const apply = (c: Config) => {
    setData(c);
    setEnabled(c.enabled);
    setCoins(String(c.seller_coins_per_inr));
    setRows(
      c.levels.map((l) => ({
        level: l.level,
        min_inr: l.min_inr == null ? '' : String(l.min_inr),
        coins: String(l.coins ?? 0),
        frame_id: l.frame_id == null ? '' : String(l.frame_id),
        entry_bar_id: l.entry_bar_id == null ? '' : String(l.entry_bar_id),
        users: l.users,
      })),
    );
  };

  useEffect(() => {
    if (!token) return;
    api<{ data: Config }>('/admin/recharge-levels', token)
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
    setBusy(true);
    try {
      const res = await api<{ data: Config }>('/admin/recharge-levels', token!, {
        method: 'PUT',
        body: JSON.stringify({
          enabled,
          seller_coins_per_inr: coins,
          levels: rows.map((r) => ({ level: r.level, min_inr: r.min_inr, coins: r.coins || 0, frame_id: r.frame_id || null, entry_bar_id: r.entry_bar_id || null })),
        }),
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
    if (enabled && !data?.start_at) {
      confirm({
        title: 'Turn on Recharge Levels?',
        message: 'Counting starts now. Recharges made before today never count. This start date stays even if you switch it off and on later.',
        confirmLabel: 'Turn on',
        onConfirm: doSave,
      });
      return;
    }
    void doSave();
  }

  const setRow = (i: number, k: 'min_inr' | 'coins' | 'frame_id' | 'entry_bar_id') => (e: { target: { value: string } }) =>
    setRows((rs) => rs.map((r, j) => (j === i ? { ...r, [k]: k === 'min_inr' ? e.target.value.replace(/[^\d.]/g, '') : k === 'coins' ? e.target.value.replace(/\D/g, '') : e.target.value } : r)));

  return (
    <main className="cp-page">
      <PageHeader
        title="Recharge Levels"
        subtitle="Total money a user recharges (Razorpay + coin seller) moves them up levels. Each level's frame / entry video is given once and kept for good. Fill levels from 1 upward; each needs more money than the one before. Empty amount = level not used."
      />
      {msg && <div className={`cp-alert is-flush ${msg.ok ? 'is-success' : ''}`} style={{ marginBottom: 14 }}>{msg.text}</div>}

      <section className="cp-card">
        <div className="cp-card-head">
          <div>
            <h2>Settings</h2>
            <p>{data?.start_at ? `Counting recharges since ${new Date(data.start_at).toLocaleString()}.` : 'Not started yet — counting starts the first time you turn it on.'}</p>
          </div>
          <div className="cp-actions">
            <button type="button" className="cp-btn cp-btn-primary" onClick={save} disabled={busy || !data}>
              {busy ? 'Working…' : 'Save'}
            </button>
          </div>
        </div>
        <div className="cp-card-body">
          <div className="cp-toggle-row">
            <div>
              <div className="cp-toggle-title">Recharge Levels</div>
              <div className={`cp-toggle-hint ${enabled ? 'tone-green' : 'tone-red'}`}>
                {enabled ? 'On — recharges count, levels and rewards are given, the app shows the card' : 'Off — nothing is counted or given, the app hides the card'}
              </div>
            </div>
            <Switch label="Recharge Levels enabled" checked={enabled} onChange={setEnabled} />
          </div>
          <div className="cp-form-grid" style={{ marginTop: 14 }}>
            <Field label="Coin seller: coins per Rs 1" hint="50000 = 5M coins from a seller count as Rs 100.">
              <input type="number" min={1} value={coins} onChange={(e) => setCoins(e.target.value)} />
            </Field>
          </div>
        </div>
        <div className="cp-table-wrap">
          <table className="cp-table">
            <thead>
              <tr>
                <th className="cp-th">Level</th>
                <th className="cp-th">Total recharge (Rs)</th>
                <th className="cp-th">Coins (once)</th>
                <th className="cp-th">Frame (forever)</th>
                <th className="cp-th">Entry video (forever)</th>
                <th className="cp-th cp-num">Users reached</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={r.level} className="cp-row">
                  <td className="cp-td" data-label="Level"><b>Level {r.level}</b></td>
                  <td className="cp-td" data-label="Total recharge (Rs)">
                    <input inputMode="numeric" value={r.min_inr} placeholder="Not used" aria-label={`Level ${r.level} amount`} onChange={setRow(i, 'min_inr')} style={{ width: 130 }} />
                  </td>
                  <td className="cp-td" data-label="Coins">
                    <input inputMode="numeric" value={r.coins} aria-label={`Level ${r.level} coins`} onChange={setRow(i, 'coins')} style={{ width: 130 }} />
                  </td>
                  <td className="cp-td" data-label="Frame">
                    <ItemPicker title={`Recharge level ${r.level} frame`} items={frames} value={r.frame_id} onChange={(v) => setRow(i, 'frame_id')({ target: { value: v } })} />
                  </td>
                  <td className="cp-td" data-label="Entry video">
                    <ItemPicker title={`Recharge level ${r.level} entry bar`} items={bars} value={r.entry_bar_id} onChange={(v) => setRow(i, 'entry_bar_id')({ target: { value: v } })} />
                  </td>
                  <td className="cp-td cp-num" data-label="Users reached">{r.users}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      {confirmNode}
    </main>
  );
}
