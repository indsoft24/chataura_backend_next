'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useAdminAuth } from '@/hooks/useAdminAuth';
import { Field, PageHeader, Switch } from '@/components/admin-ui';
import { ItemPicker, PickItem } from '@/app/components/ItemPicker';

/**
 * Level Rewards — what a user gets once for passing an XP level (the level that grows with spending):
 * coins, a timed frame and / or a timed entry bar. Recharge-level rewards are on the Recharge Levels page.
 */

type Row = { level: string; coins: string; frame_id: string; frame_days: string; entry_bar_id: string; entry_bar_days: string; users: number };
type Config = { enabled: boolean; backfill: number; rows: Array<{ level: number; coins: number; frame_id: number | null; frame_days: number; entry_bar_id: number | null; entry_bar_days: number; users: number }> };

/** Frames from their own system can't be given (the backend refuses them too). */
const NOT_GIVABLE_FRAMES = new Set(['rocket', 'rank', 'special', 'svip', 'role', 'relationship', 'private']);
const digits = (v: string) => v.replace(/\D/g, '');

export default function LevelRewardsPage() {
  const { token } = useAdminAuth();
  const [enabled, setEnabled] = useState(false);
  const [backfill, setBackfill] = useState('3');
  const [rows, setRows] = useState<Row[]>([]);
  const [frames, setFrames] = useState<PickItem[]>([]);
  const [bars, setBars] = useState<PickItem[]>([]);
  const [newLevel, setNewLevel] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const flash = useCallback((ok: boolean, text: string) => {
    setMsg({ ok, text });
    setTimeout(() => setMsg(null), 6000);
  }, []);

  const apply = (c: Config) => {
    setEnabled(c.enabled);
    setBackfill(String(c.backfill));
    setRows(
      c.rows.map((r) => ({
        level: String(r.level),
        coins: String(r.coins),
        frame_id: r.frame_id == null ? '' : String(r.frame_id),
        frame_days: String(r.frame_days),
        entry_bar_id: r.entry_bar_id == null ? '' : String(r.entry_bar_id),
        entry_bar_days: String(r.entry_bar_days),
        users: r.users,
      })),
    );
  };

  useEffect(() => {
    if (!token) return;
    api<{ data: Config }>('/admin/level-rewards', token)
      .then((r) => apply(r.data))
      .catch((e) => flash(false, String(e?.message ?? e)));
    api<{ data?: { frames: Array<PickItem & { is_active: boolean }> } }>('/admin/frames', token)
      .then((r) => setFrames((r.data?.frames ?? []).filter((f) => f.is_active && !NOT_GIVABLE_FRAMES.has((f.category ?? '').toLowerCase()))))
      .catch(() => setFrames([]));
    api<{ data?: { entry_bars: Array<PickItem & { is_active: boolean; svip_level?: number }> } }>('/admin/entry-bars', token)
      .then((r) => setBars((r.data?.entry_bars ?? []).filter((b) => b.is_active && !(b.svip_level ?? 0))))
      .catch(() => setBars([]));
  }, [token, flash]);

  async function save() {
    setBusy(true);
    try {
      const res = await api<{ data: Config }>('/admin/level-rewards', token!, {
        method: 'PUT',
        body: JSON.stringify({
          enabled,
          backfill,
          rows: rows.map((r) => ({
            level: r.level,
            coins: r.coins || 0,
            frame_id: r.frame_id || null,
            frame_days: r.frame_days,
            entry_bar_id: r.entry_bar_id || null,
            entry_bar_days: r.entry_bar_days,
          })),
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

  const set = (i: number, k: keyof Row, v: string) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  const addLevel = () => {
    const lv = digits(newLevel);
    if (!lv || rows.some((r) => r.level === lv)) return flash(false, lv ? `Level ${lv} is already in the list.` : 'Type a level number first.');
    setRows((rs) => [...rs, { level: lv, coins: '0', frame_id: '', frame_days: '7', entry_bar_id: '', entry_bar_days: '7', users: 0 }].sort((a, b) => Number(a.level) - Number(b.level)));
    setNewLevel('');
  };

  return (
    <main className="cp-page">
      <PageHeader
        title="Level Rewards"
        subtitle="What a user gets once when their XP level (grows by spending coins on gifts and games) reaches a level below: coins, a frame and an entry bar, each for a set number of days. A level row with nothing in it is removed on save. Recharge-level rewards are set on the Recharge Levels page."
      />
      {msg && <div className={`cp-alert is-flush ${msg.ok ? 'is-success' : ''}`} style={{ marginBottom: 14 }}>{msg.text}</div>}
      <section className="cp-card">
        <div className="cp-card-head">
          <div>
            <h2>Settings</h2>
            <p>Rewards arrive within a minute of reaching the level, with a notification. Rows are saved together; the change applies at once.</p>
          </div>
          <div className="cp-actions">
            <button type="button" className="cp-btn cp-btn-primary" onClick={save} disabled={busy}>{busy ? 'Working…' : 'Save'}</button>
          </div>
        </div>
        <div className="cp-card-body">
          <div className="cp-toggle-row">
            <div>
              <div className="cp-toggle-title">Level Rewards</div>
              <div className={`cp-toggle-hint ${enabled ? 'tone-green' : 'tone-red'}`}>
                {enabled ? 'On — users get the rewards below when they reach those levels (users already past them get the newest few)' : 'Off — nothing is given'}
              </div>
            </div>
            <Switch label="Level Rewards enabled" checked={enabled} onChange={setEnabled} />
          </div>
          <div className="cp-form-grid" style={{ marginTop: 14 }}>
            <Field label="Catch-up: newest levels given to users already past them" hint="A user who passed 10 reward levels before this started gets only the newest 3 (set here); the older ones are skipped. A user who levels up normally gets each one.">
              <input inputMode="numeric" value={backfill} onChange={(e) => setBackfill(digits(e.target.value))} style={{ width: 90 }} />
            </Field>
            <Field label="Add a level" hint="Type the level number, then Add.">
              <div style={{ display: 'flex', gap: 8 }}>
                <input inputMode="numeric" value={newLevel} onChange={(e) => setNewLevel(digits(e.target.value))} style={{ width: 90 }} aria-label="New level" />
                <button type="button" className="cp-btn" onClick={addLevel}>Add</button>
              </div>
            </Field>
          </div>
        </div>
        <div className="cp-table-wrap">
          <table className="cp-table">
            <thead>
              <tr>
                <th className="cp-th">Reaching level</th>
                <th className="cp-th">Coins</th>
                <th className="cp-th">Frame</th>
                <th className="cp-th">Frame days</th>
                <th className="cp-th">Entry bar</th>
                <th className="cp-th">Entry bar days</th>
                <th className="cp-th cp-num">Users got it</th>
                <th className="cp-th" />
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={r.level} className="cp-row">
                  <td className="cp-td" data-label="Level"><b>Level {r.level}</b></td>
                  <td className="cp-td" data-label="Coins">
                    <input inputMode="numeric" value={r.coins} aria-label={`Level ${r.level} coins`} onChange={(e) => set(i, 'coins', digits(e.target.value))} style={{ width: 120 }} />
                  </td>
                  <td className="cp-td" data-label="Frame">
                    <ItemPicker title={`Level ${r.level} frame`} items={frames} value={r.frame_id} onChange={(v) => set(i, 'frame_id', v)} hidePremiumDefault />
                  </td>
                  <td className="cp-td" data-label="Frame days">
                    <input inputMode="numeric" value={r.frame_days} aria-label={`Level ${r.level} frame days`} onChange={(e) => set(i, 'frame_days', digits(e.target.value))} style={{ width: 60 }} />
                  </td>
                  <td className="cp-td" data-label="Entry bar">
                    <ItemPicker title={`Level ${r.level} entry bar`} items={bars} value={r.entry_bar_id} onChange={(v) => set(i, 'entry_bar_id', v)} />
                  </td>
                  <td className="cp-td" data-label="Entry bar days">
                    <input inputMode="numeric" value={r.entry_bar_days} aria-label={`Level ${r.level} entry bar days`} onChange={(e) => set(i, 'entry_bar_days', digits(e.target.value))} style={{ width: 60 }} />
                  </td>
                  <td className="cp-td cp-num" data-label="Users got it">{r.users}</td>
                  <td className="cp-td">
                    <button type="button" className="cp-btn" onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}>Remove</button>
                  </td>
                </tr>
              ))}
              {rows.length === 0 && (
                <tr><td className="cp-td" colSpan={8}>No level rewards yet. Add a level above.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </main>
  );
}
