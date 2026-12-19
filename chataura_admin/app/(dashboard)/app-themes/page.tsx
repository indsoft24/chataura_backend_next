'use client';

import { useEffect, useState } from 'react';
import { api, uploadAdminFile } from '@/lib/api';
import { useAdminAuth } from '@/hooks/useAdminAuth';
import { Field, Modal, PageHeader, Switch, errorText, useConfirm, useToasts } from '@/components/admin-ui';

type Theme = {
  id: number;
  key: string;
  name: string;
  is_active: boolean;
  starts_at: string | null;
  ends_at: string | null;
  priority: number;
  assets: Record<string, string>;
};

/** Where each slot shows in the app and the picture size it should have. Same names as the backend THEME_SLOTS. */
const SLOT_GROUPS: { title: string; slots: [string, string, string][] }[] = [
  { title: 'Home', slots: [
    ['home_bg', 'Top background', '1080×608'], ['home_search', 'Search icon', '128×128'], ['home_bell', 'Bell icon', '128×128'],
    ['home_ranking', 'Ranking card', '192×192'], ['home_cp', 'CP · BCP card', '192×192'], ['home_myroom', 'My Room card', '192×192'],
    ['nav_home', 'Bottom bar: Home', '128×128'], ['nav_reels', 'Bottom bar: Reels', '128×128'],
    ['nav_message', 'Bottom bar: Message', '128×128'], ['nav_me', 'Bottom bar: Me', '128×128'],
  ] },
  { title: 'Me tab', slots: [
    ['profile_bg', 'Top background', '1080×1920'], ['tile_svip', 'SVIP tile', '192×192'], ['tile_earn', 'Earn tile', '192×192'],
    ['tile_store', 'Store tile', '192×192'], ['tile_cashcard', 'Cash card tile', '192×192'], ['tile_refer', 'Refer tile', '192×192'],
    ['menu_edit', 'Edit profile', '128×128'], ['menu_visitors', 'Visitors', '128×128'], ['menu_requests', 'Friend requests', '128×128'],
    ['menu_relations', 'Relationships', '128×128'], ['menu_rank', 'Rank', '128×128'], ['menu_moments', 'Moments', '128×128'],
    ['menu_safety', 'Safety', '128×128'], ['menu_faq', 'FAQ', '128×128'], ['menu_settings', 'Settings', '128×128'],
  ] },
  { title: 'Profile sheet (tap a user)', slots: [
    ['sheet_bg', 'Sheet background', '1080×1920'], ['sheet_profile', 'Profile button', '192×192'],
    ['sheet_message', 'Message button', '192×192'], ['sheet_gift', 'Gift button', '192×192'],
  ] },
  { title: 'Room', slots: [['seat_mic', 'Empty seat icon', '192×192'], ['seat_ring', 'Empty seat ring', '192×192']] },
];
const ALL_SLOTS = SLOT_GROUPS.flatMap((g) => g.slots.map((s) => s[0]));

type Draft = { id?: number; key: string; name: string; isActive: boolean; startsAt: string; endsAt: string; priority: string; assets: Record<string, string> };

// datetime-local works in the admin's own clock (IST for the team)
const toLocal = (iso: string | null) => {
  if (!iso) return '';
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
const fromLocal = (v: string) => (v ? new Date(v).toISOString() : null);
const when = (t: Theme) =>
  !t.starts_at && !t.ends_at ? 'Any time' : `${t.starts_at ? new Date(t.starts_at).toLocaleString() : '…'} → ${t.ends_at ? new Date(t.ends_at).toLocaleString() : '…'}`;

export default function AppThemesPage() {
  const { token } = useAdminAuth();
  const { toast, toastNode } = useToasts();
  const { confirm, confirmNode } = useConfirm();
  const [themes, setThemes] = useState<Theme[] | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState<string | null>(null);
  const [formError, setFormError] = useState('');

  async function load() {
    if (!token) return;
    try {
      const [t, s] = await Promise.all([
        api<{ data?: { themes: Theme[] } }>('/admin/app-themes', token),
        api<{ data?: { settings?: Record<string, unknown> } }>('/admin/settings', token),
      ]);
      setThemes(t.data?.themes ?? []);
      setEnabled(s.data?.settings?.themes_enabled === true);
    } catch (e) {
      toast('error', errorText(e, 'Could not load themes'));
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  function flipMaster(on: boolean) {
    confirm({
      title: `Turn app themes ${on ? 'on' : 'off'}?`,
      message: on ? 'Every phone shows the live theme (inside its dates) within about an hour.' : 'Every phone goes back to the normal look.',
      confirmLabel: on ? 'Turn on' : 'Turn off',
      tone: on ? 'success' : 'danger',
      onConfirm: async () => {
        await api('/admin/settings', token!, { method: 'PATCH', body: JSON.stringify({ themes_enabled: on }) });
        setEnabled(on);
        toast('success', `App themes ${on ? 'ON' : 'OFF'}`);
      },
    });
  }

  async function toggle(t: Theme) {
    try {
      await api(`/admin/app-themes/${t.id}`, token!, { method: 'PATCH', body: JSON.stringify({ is_active: !t.is_active }) });
      setThemes((ts) => ts?.map((x) => (x.id === t.id ? { ...x, is_active: !t.is_active } : x)) ?? ts);
    } catch (e) {
      toast('error', errorText(e, 'Could not update theme'));
    }
  }

  function remove(t: Theme) {
    confirm({
      title: `Delete “${t.name}”?`,
      message: 'Phones go back to the normal look if this theme was live. The pictures stay on the CDN.',
      confirmLabel: 'Delete theme',
      tone: 'danger',
      onConfirm: async () => {
        await api(`/admin/app-themes/${t.id}`, token!, { method: 'DELETE' });
        toast('success', `${t.name} deleted`);
        void load();
      },
    });
  }

  const set = (patch: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  const setAsset = (slot: string, url: string) =>
    setDraft((d) => {
      if (!d) return d;
      const assets = { ...d.assets };
      if (url) assets[slot] = url; else delete assets[slot];
      return { ...d, assets };
    });

  /** One picture per slot; several files at once are matched by file name (home_bg.webp → home_bg). */
  async function upload(files: FileList | null, slot?: string) {
    if (!files?.length || !token) return;
    const jobs = Array.from(files)
      .map((f) => ({ f, s: slot ?? f.name.replace(/\.[^.]+$/, '') }))
      .filter((j) => ALL_SLOTS.includes(j.s));
    if (!jobs.length) {
      setFormError('No file name matched a slot (e.g. home_bg.webp).');
      return;
    }
    setFormError('');
    for (const j of jobs) {
      setUploading(j.s);
      try {
        setAsset(j.s, await uploadAdminFile(j.f, token));
      } catch (e) {
        setFormError(errorText(e, `Upload failed: ${j.f.name}`));
        break;
      }
    }
    setUploading(null);
  }

  async function save() {
    if (!token || !draft) return;
    if (!draft.name.trim()) return setFormError('Name is required');
    setSaving(true);
    setFormError('');
    const body = {
      name: draft.name.trim(),
      is_active: draft.isActive,
      starts_at: fromLocal(draft.startsAt),
      ends_at: fromLocal(draft.endsAt),
      priority: Number(draft.priority) || 0,
      assets: draft.assets,
    };
    try {
      if (draft.id) await api(`/admin/app-themes/${draft.id}`, token, { method: 'PATCH', body: JSON.stringify(body) });
      else await api('/admin/app-themes', token, { method: 'POST', body: JSON.stringify({ ...body, key: draft.key.trim() }) });
      toast('success', `${body.name} saved`);
      setDraft(null);
      void load();
    } catch (e) {
      setFormError(errorText(e, 'Failed to save theme'));
    } finally {
      setSaving(false);
    }
  }

  const edit = (t?: Theme) => {
    setFormError('');
    setDraft(t
      ? { id: t.id, key: t.key, name: t.name, isActive: t.is_active, startsAt: toLocal(t.starts_at), endsAt: toLocal(t.ends_at), priority: String(t.priority), assets: { ...t.assets } }
      : { key: '', name: '', isActive: false, startsAt: '', endsAt: '', priority: '0', assets: {} });
  };

  return (
    <main className="cp-page">
      <PageHeader
        title="App Themes"
        subtitle="Festival look for Home, Me tab, profile sheet and empty room seats. A slot without a picture keeps the normal look."
        actions={<button type="button" className="cp-btn cp-btn-accent cp-btn-lg" onClick={() => edit()}>+ New theme</button>}
      />

      <section className="cp-card" style={{ marginBottom: 16 }}>
        <div className="cp-card-body">
          <div className="cp-toggle-row">
            <div>
              <div className="cp-toggle-title">
                App themes <span className={`cp-badge ${enabled ? 'green' : ''}`}>{enabled ? 'On' : 'Off'}</span>
              </div>
              <div className="cp-toggle-hint">Main switch. When on, phones show the theme that is on and inside its dates (higher priority wins).</div>
            </div>
            <Switch label="App themes" checked={enabled} onChange={flipMaster} />
          </div>
        </div>
      </section>

      <section className="cp-card">
        {!themes ? (
          <div className="cp-card-body"><div className="cp-skeleton" /><div className="cp-skeleton" /></div>
        ) : themes.length === 0 ? (
          <div className="cp-empty"><div className="cp-empty-title">No themes yet</div>Add the first festival theme.</div>
        ) : (
          <div className="cp-card-body" style={{ display: 'grid', gap: 10 }}>
            {themes.map((t) => (
              <div key={t.id} className="cp-toggle-row">
                <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  {t.assets.home_bg ? <img src={t.assets.home_bg} alt="" style={{ width: 96, height: 54, objectFit: 'cover', borderRadius: 8 }} /> : null}
                  <div>
                    <div className="cp-toggle-title">
                      {t.name} <span className={`cp-badge ${t.is_active ? 'green' : ''}`}>{t.is_active ? 'On' : 'Off'}</span>
                    </div>
                    <div className="cp-toggle-hint">
                      {when(t)} · priority {t.priority} · {Object.keys(t.assets).length}/{ALL_SLOTS.length} pictures
                    </div>
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <Switch label={t.name} checked={t.is_active} onChange={() => void toggle(t)} />
                  <button type="button" className="cp-btn" onClick={() => edit(t)}>Edit</button>
                  <button type="button" className="cp-btn cp-btn-ghost" onClick={() => remove(t)}>Delete</button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {draft && (
        <Modal
          title={draft.id ? `Edit ${draft.name}` : 'New app theme'}
          size="xl"
          busy={saving}
          onClose={() => setDraft(null)}
          onSubmit={() => void save()}
          footer={
            <>
              <button type="button" className="cp-btn cp-btn-ghost" disabled={saving} onClick={() => setDraft(null)}>Cancel</button>
              <button type="submit" className="cp-btn cp-btn-primary" disabled={saving || !!uploading}>{saving ? 'Saving…' : 'Save'}</button>
            </>
          }
        >
          <div className="cp-form-grid is-2up">
            <Field label="Name *"><input autoFocus placeholder="e.g. Christmas" value={draft.name} onChange={(e) => set({ name: e.target.value })} /></Field>
            <Field label="Key" hint="Fixed after creating. Letters, numbers, _.">
              <input placeholder="christmas" value={draft.key} disabled={!!draft.id} onChange={(e) => set({ key: e.target.value })} />
            </Field>
            <Field label="Starts" hint="Empty = any time."><input type="datetime-local" value={draft.startsAt} onChange={(e) => set({ startsAt: e.target.value })} /></Field>
            <Field label="Ends" hint="Empty = no end."><input type="datetime-local" value={draft.endsAt} onChange={(e) => set({ endsAt: e.target.value })} /></Field>
            <Field label="Priority" hint="Higher wins if two themes are live."><input type="number" value={draft.priority} onChange={(e) => set({ priority: e.target.value })} /></Field>
            <div className="cp-toggle-row">
              <div className="cp-toggle-title">Theme on</div>
              <Switch label="Theme on" checked={draft.isActive} onChange={(v) => set({ isActive: v })} />
            </div>
          </div>

          <Field label="Upload many at once" hint="Name each file after its slot, e.g. home_bg.webp, seat_mic.webp. WebP, sizes below.">
            <input type="file" multiple accept="image/webp,image/png" onChange={(e) => void upload(e.target.files)} />
          </Field>

          {SLOT_GROUPS.map((g) => (
            <div key={g.title} style={{ marginTop: 14 }}>
              <h4 style={{ margin: '0 0 8px' }}>{g.title}</h4>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 10 }}>
                {g.slots.map(([slot, label, size]) => {
                  const url = draft.assets[slot];
                  return (
                    <div key={slot} style={{ border: '1px solid var(--cp-border, #e5e7eb)', borderRadius: 10, padding: 8, fontSize: 12 }}>
                      <div style={{ height: 72, background: '#1f2937', borderRadius: 8, display: 'grid', placeItems: 'center', overflow: 'hidden' }}>
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        {url ? <img src={url} alt="" style={{ maxWidth: '100%', maxHeight: 72, objectFit: 'contain' }} /> : <span style={{ color: '#9ca3af' }}>{uploading === slot ? 'Uploading…' : 'Normal look'}</span>}
                      </div>
                      <div style={{ fontWeight: 600, marginTop: 6 }}>{label}</div>
                      <div style={{ color: '#6b7280' }}>{slot} · {size}</div>
                      <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                        <label className="cp-btn" style={{ cursor: 'pointer' }}>
                          {url ? 'Replace' : 'Upload'}
                          <input type="file" accept="image/webp,image/png" hidden onChange={(e) => void upload(e.target.files, slot)} />
                        </label>
                        {url ? <button type="button" className="cp-btn cp-btn-ghost" onClick={() => setAsset(slot, '')}>Clear</button> : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
          {formError && <div className="cp-alert">{formError}</div>}
        </Modal>
      )}
      {confirmNode}
      {toastNode}
    </main>
  );
}
