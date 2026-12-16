'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useAdminAuth } from '@/hooks/useAdminAuth';
import { readTier } from '@/lib/tier';
import { Field, PageHeader, Switch, errorText, useToasts } from '@/components/admin-ui';
import type { SettingsPage } from '@/lib/settings-pages';

// Shown until the server answers, and for keys a CEO cannot read.
const DEFAULTS: Record<string, unknown> = {
  gift_commission_pct: 20,
  star_chat_price_per_min: 5,
  star_chat_commission_pct: 30,
  min_withdrawal: 100,
  max_withdrawal: 50000,
  inr_per_usd: 83.5,
  usd_price_markup_pct: 10,
  gems_per_rupee: 10,
  gems_per_dollar: 835,
  gems_per_coin: 10,
  streak_enabled: true,
  streak_day_1_coins: 10,
  streak_day_2_coins: 20,
  streak_day_3_coins: 30,
  streak_day_4_coins: 40,
  streak_day_5_coins: 50,
  streak_day_6_coins: 60,
  streak_day_7_coins: 100,
  referral_reward_referrer: 50,
  referral_reward_referee: 50,
  referral_milestone_enabled: true,
  referral_milestone_required_count: 5,
  referral_milestone_coins: 100,
  referral_milestone_2_enabled: false,
  referral_milestone_2_required_count: 10,
  referral_milestone_2_coins: 0,
  referral_milestone_3_enabled: false,
  referral_milestone_3_required_count: 15,
  referral_milestone_3_coins: 0,
  host_hourly_enabled: false,
  host_hourly_reward: 'coins',
  host_hourly_amount: 0,
  host_hourly_max_hours: 8,
  app_latest_version_code: 0,
  app_min_version_code: 0,
  admob_enabled: false,
  admob_ad_coins: 10,
  admob_daily_ad_limit: 5,
  staff_commission_ceo_percent: 5,
  staff_commission_manager_percent: 3,
  staff_commission_admin_percent: 2,
  room_gift_big_animation_threshold_coins: 5000,
  room_gift_banner_duration_small_ms: 3000,
  room_gift_banner_duration_big_ms: 6000,
  room_video_enabled: true,
  greedy_enabled: true,
  greedy_christmas_enabled: false,
  room_member_timeout_seconds: 90,
  lucky_gift_min_coins: 2000,
  lucky_rebate_min_pct: 1,
  lucky_rebate_max_pct: 40,
};

/** Flashes the setting named in the URL hash (set by the sidebar search). */
function useHashHighlight(ready: boolean) {
  useEffect(() => {
    if (!ready) return;
    const show = () => {
      const el = document.getElementById(`set-${decodeURIComponent(location.hash.slice(1))}`);
      if (!el) return;
      el.scrollIntoView({ block: 'center' });
      el.classList.remove('set-hit');
      void el.offsetWidth;
      el.classList.add('set-hit');
    };
    show();
    window.addEventListener('hashchange', show);
    return () => window.removeEventListener('hashchange', show);
  }, [ready]);
}

export function SettingsForm({ page }: { page: SettingsPage }) {
  const { token } = useAdminAuth();
  const { toast, toastNode } = useToasts();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState<Record<string, any>>(DEFAULTS);
  const [saved, setSaved] = useState('');
  const [superadmin, setSuperadmin] = useState(false);

  useEffect(() => setSuperadmin(readTier() === 'superadmin'), []);
  useHashHighlight(!loading);

  useEffect(() => {
    if (!token) return;
    (async () => {
      setLoading(true);
      try {
        const res = await api<any>('/admin/settings', token);
        const next = { ...DEFAULTS, ...(res.data?.settings ?? {}) };
        setForm(next);
        setSaved(JSON.stringify(next));
      } catch (err) {
        toast('error', errorText(err, 'Failed to load settings'));
      } finally {
        setLoading(false);
      }
    })();
  }, [token, toast]);

  const dirty = !loading && saved !== '' && JSON.stringify(form) !== saved;
  const set = (key: string, value: unknown) => setForm((prev) => ({ ...prev, [key]: value }));

  async function save() {
    if (!token) return;
    const problem = page.check?.(form);
    if (problem) return toast('error', problem);
    setSaving(true);
    try {
      // Send only what changed: sending the whole form made the server pick up stale copies of a setting.
      const before = JSON.parse(saved || '{}');
      const changed = Object.fromEntries(Object.entries(form).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(before[k])));
      const res = await api<any>('/admin/settings', token, { method: 'PATCH', body: JSON.stringify(changed) });
      const next = { ...form, ...(res.data?.settings ?? {}) };
      setForm(next);
      setSaved(JSON.stringify(next));
      toast('success', 'Saved. Live in the app now.');
    } catch (err) {
      toast('error', errorText(err, 'Failed to save'));
    } finally {
      setSaving(false);
    }
  }

  const groups = page.groups.filter((g) => superadmin || !g.superOnly);

  return (
    <main className="cp-page">
      <style dangerouslySetInnerHTML={{ __html: SET_STYLES }} />
      <PageHeader title={page.title} subtitle={page.subtitle} />

      <form
        className="cp-card"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        {loading ? (
          <div className="cp-card-body" style={{ display: 'grid', gap: 12 }}>
            <div className="cp-skeleton" /><div className="cp-skeleton" /><div className="cp-skeleton" />
          </div>
        ) : (
          <div className="cp-card-body set-body">
            {groups.map((g, gi) => (
              <section key={gi} className="set-group">
                {g.title ? (
                  <div className="set-group-head">
                    <h3>{g.title}</h3>
                    {g.hint ? <p>{g.hint}</p> : null}
                  </div>
                ) : null}
                <div className={`set-grid cols-${g.cols ?? 2}`}>
                  {g.items.map((it, i) =>
                    it.kind === 'toggle' ? (
                      <div key={it.key} id={`set-${it.key}`} className="cp-toggle-row is-wide">
                        <div>
                          <div className="cp-toggle-title">{it.label}</div>
                          {it.hint ? <div className="cp-toggle-hint">{it.hint}</div> : null}
                        </div>
                        <Switch
                          label={it.label}
                          checked={it.defaultOn ? form[it.key] !== false : Boolean(form[it.key])}
                          onChange={(v) => set(it.key, v)}
                        />
                      </div>
                    ) : it.kind === 'select' ? (
                      <div key={it.key} id={`set-${it.key}`}>
                        <Field label={it.label} hint={it.hint}>
                          <select value={String(form[it.key] ?? '')} onChange={(e) => set(it.key, e.target.value)}>
                            {it.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                          </select>
                        </Field>
                      </div>
                    ) : it.kind === 'note' ? (
                      <div key={i} className="cp-note is-wide">{it.text}</div>
                    ) : (
                      <div key={it.key} id={`set-${it.key}`}>
                        <Field label={it.label} hint={it.hint}>
                          <div className="cp-unit">
                            <input
                              type="number"
                              inputMode="decimal"
                              min={it.min}
                              max={it.max}
                              step={it.step}
                              value={form[it.key] ?? ''}
                              onChange={(e) => set(it.key, Number(e.target.value))}
                            />
                            {it.unit ? <span>{it.unit}</span> : null}
                          </div>
                        </Field>
                      </div>
                    ),
                  )}
                </div>
              </section>
            ))}
          </div>
        )}
        <div className={`set-savebar ${dirty ? 'is-dirty' : ''}`}>
          <span>{dirty ? 'You have unsaved changes' : 'All changes saved'}</span>
          <button type="submit" className="cp-btn cp-btn-accent cp-btn-lg" disabled={saving || loading || !dirty}>
            {saving ? 'Saving…' : 'Save changes'}
          </button>
        </div>
      </form>
      {toastNode}
    </main>
  );
}

const SET_STYLES = `
.set-body { display: grid; gap: 26px; }
.set-group-head { margin-bottom: 12px; }
.set-group-head h3 { margin: 0; font-size: 0.95rem; font-weight: 700; color: #111827; }
.set-group-head p { margin: 2px 0 0; font-size: 0.82rem; color: #6b7280; }
.set-group + .set-group:not(:has(.set-group-head)) { margin-top: -12px; }
.set-grid { display: grid; gap: 14px 18px; grid-template-columns: repeat(2, minmax(0, 1fr)); max-width: 880px; }
.set-grid.cols-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.set-grid.cols-4 { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.set-grid .is-wide { grid-column: 1 / -1; }
.set-hit { animation: set-hit 2.4s ease-out; border-radius: 10px; }
@keyframes set-hit { 0%, 40% { box-shadow: 0 0 0 3px #f59e0b; background: #fffbeb; } 100% { box-shadow: 0 0 0 3px transparent; } }
.set-savebar { position: relative; display: flex; align-items: center; justify-content: flex-end; gap: 14px; padding: 12px 20px; border-top: 1px solid #e5e7eb; background: rgba(255,255,255,0.96); backdrop-filter: blur(6px); border-radius: 0 0 14px 14px; z-index: 5; }
.set-savebar span { font-size: 0.84rem; color: #9ca3af; }
.set-savebar.is-dirty { position: sticky; bottom: 0; box-shadow: 0 -6px 16px rgba(16,24,40,0.06); }
.set-savebar.is-dirty span { color: #b45309; font-weight: 600; }
@media (max-width: 900px) {
  .set-grid.cols-3, .set-grid.cols-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 640px) {
  .set-body { gap: 22px; }
  .set-grid { grid-template-columns: minmax(0, 1fr); gap: 12px; }
  .set-grid.cols-3, .set-grid.cols-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .set-savebar { padding: 10px 14px calc(10px + env(safe-area-inset-bottom)); justify-content: space-between; }
}
`;
