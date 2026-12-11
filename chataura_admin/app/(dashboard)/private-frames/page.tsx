'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useAdminAuth } from '@/hooks/useAdminAuth';
import { PageHeader, errorText, useConfirm, useToasts } from '@/components/admin-ui';
import { FrameTabs } from '@/app/components/FrameTabs';

type PFrame = { id: number; name: string; is_active: boolean; image_url: string | null; animation_url: string | null; holders: number };
type Holder = { user_id: string; display_id: string | null; name: string | null; avatar_url: string | null; given_at: string; expires_at: string | null; expired: boolean };
type Found = { id: string; display_id: string | null; name: string | null; avatar_url: string | null };

export default function PrivateFramesPage() {
  const { token } = useAdminAuth();
  const { toast, toastNode } = useToasts();
  const { confirm, confirmNode } = useConfirm();
  const [frames, setFrames] = useState<PFrame[]>([]);
  const [sel, setSel] = useState<PFrame | null>(null);
  const [holders, setHolders] = useState<Holder[]>([]);
  const [q, setQ] = useState('');
  const [found, setFound] = useState<Found[] | null>(null);
  const [days, setDays] = useState('');

  async function loadFrames() {
    if (!token) return;
    try {
      const res = await api<any>('/admin/private-frames', token);
      const list: PFrame[] = res.data?.frames ?? [];
      setFrames(list);
      setSel((cur) => (cur ? list.find((f) => f.id === cur.id) ?? null : list[0] ?? null));
    } catch (err) {
      toast('error', errorText(err, 'Could not load frames'));
    }
  }
  async function loadHolders(f: PFrame | null) {
    if (!token || !f) return setHolders([]);
    try {
      const res = await api<any>(`/admin/private-frames/${f.id}/holders`, token);
      setHolders(res.data?.holders ?? []);
    } catch (err) {
      toast('error', errorText(err, 'Could not load the list'));
    }
  }
  useEffect(() => { void loadFrames(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [token]);
  useEffect(() => { void loadHolders(sel); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [sel?.id, token]);

  async function search() {
    if (!q.trim()) return;
    try {
      const res = await api<any>(`/admin/private-frames/find-user?q=${encodeURIComponent(q.trim())}`, token);
      setFound(res.data?.users ?? []);
    } catch (err) {
      toast('error', errorText(err, 'Search failed'));
    }
  }

  async function give(u: Found) {
    if (!sel) return;
    try {
      const res = await api<any>(`/admin/private-frames/${sel.id}/grant`, token, {
        method: 'POST',
        body: JSON.stringify({ user_id: u.id, days: days.trim() ? Number(days) : undefined }),
      });
      const exp = res.data?.expires_at;
      toast('success', `Given to ${u.name ?? u.display_id}${exp ? ` until ${new Date(exp).toLocaleDateString()}` : ' (no end date)'}`);
      setFound(null); setQ(''); setDays('');
      await loadHolders(sel); await loadFrames();
    } catch (err) {
      toast('error', errorText(err, 'Could not give the frame'));
    }
  }

  function remove(h: Holder) {
    if (!sel) return;
    confirm({
      title: 'Take this frame back?',
      message: `${h.name ?? h.display_id} will not be able to use "${sel.name}" any more. If they are wearing it, it comes off.`,
      confirmLabel: 'Take back',
      tone: 'danger',
      onConfirm: async () => {
        await api(`/admin/private-frames/${sel.id}/revoke`, token, { method: 'POST', body: JSON.stringify({ user_id: h.user_id }) });
        toast('success', 'Taken back');
        await loadHolders(sel); await loadFrames();
      },
    });
  }

  const preview = (f: PFrame) => f.animation_url || f.image_url;

  return (
    <main className="cp-page">
      <PageHeader
        title="Private Frames"
        subtitle="A private frame can be used only by the members you give it to. Make the frame on the Frames page with category “private”, then give it here. Leave days empty for no end date."
      />
      <FrameTabs />

      <section className="cp-card">
        {frames.length === 0 ? (
          <p>No private frames yet. On the Frames page add a frame and choose category “private”.</p>
        ) : (
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            {frames.map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => { setSel(f); setFound(null); }}
                className="cp-card"
                style={{ width: 150, textAlign: 'center', outline: sel?.id === f.id ? '3px solid #7c3aed' : 'none', opacity: f.is_active ? 1 : 0.5, cursor: 'pointer' }}
              >
                {preview(f) && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={preview(f)!} alt={f.name} style={{ width: '100%', aspectRatio: '1 / 1', objectFit: 'contain', background: '#2a2140', borderRadius: 8 }} />
                )}
                <div><strong>{f.name}</strong></div>
                <div style={{ fontSize: 12 }}>{f.holders} member{f.holders === 1 ? '' : 's'}{f.is_active ? '' : ' · off'}</div>
              </button>
            ))}
          </div>
        )}
      </section>

      {sel && (
        <>
          <section className="cp-card">
            <h3 style={{ marginTop: 0 }}>Give “{sel.name}”</h3>
            <div className="cp-toolbar" style={{ gap: 8, flexWrap: 'wrap' }}>
              <input value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void search()} placeholder="User ID (the number shown in the app)" style={{ minWidth: 280 }} />
              <button type="button" className="cp-btn cp-btn-primary" onClick={() => void search()}>Find</button>
              <input value={days} onChange={(e) => setDays(e.target.value.replace(/\D/g, ''))} placeholder="Days (empty = no end)" style={{ width: 170 }} />
            </div>
            {found && (found.length === 0 ? <p>No user found for “{q}”.</p> : found.map((u) => (
              <div key={u.id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '8px 0' }}>
                {u.avatar_url && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={u.avatar_url} alt="" style={{ width: 44, height: 44, borderRadius: '50%', objectFit: 'cover' }} />
                )}
                <div style={{ flex: 1 }}><strong>{u.name ?? '—'}</strong> · ID {u.display_id ?? u.id}</div>
                <button type="button" className="cp-btn cp-btn-primary" onClick={() => void give(u)}>Give frame{days ? ` for ${days} days` : ''}</button>
              </div>
            )))}
          </section>

          <section className="cp-card">
            <div className="cp-summary"><strong>{holders.length}</strong> member{holders.length === 1 ? '' : 's'} have this frame</div>
            <div className="cp-table-wrap">
              <table className="cp-table">
                <thead><tr><th className="cp-th">Member</th><th className="cp-th">ID</th><th className="cp-th">Given</th><th className="cp-th">Ends</th><th className="cp-th cp-num">Action</th></tr></thead>
                <tbody>
                  {holders.length === 0 ? (
                    <tr><td className="cp-td" colSpan={5}>Nobody yet.</td></tr>
                  ) : holders.map((h) => (
                    <tr key={h.user_id} className="cp-row">
                      <td className="cp-td">{h.name ?? '—'}</td>
                      <td className="cp-td">{h.display_id ?? h.user_id}</td>
                      <td className="cp-td">{new Date(h.given_at).toLocaleDateString()}</td>
                      <td className="cp-td">{h.expires_at ? `${new Date(h.expires_at).toLocaleDateString()}${h.expired ? ' (ended)' : ''}` : 'Never'}</td>
                      <td className="cp-td cp-num"><button type="button" className="cp-btn cp-btn-danger-soft" onClick={() => remove(h)}>Take back</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
      {confirmNode}
      {toastNode}
    </main>
  );
}
