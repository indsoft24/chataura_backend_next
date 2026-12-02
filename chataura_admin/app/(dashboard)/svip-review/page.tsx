'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useAdminAuth } from '@/hooks/useAdminAuth';
import { atLeast, readTier } from '@/lib/tier';
import { PageHeader, errorText, useConfirm, useToasts } from '@/components/admin-ui';

type Who = { user_id: string; display_id: string | null; name: string | null };
type Motion = Who & { url: string | null; submitted_at: string };
type Theme = Who & { id: number; name: string; url: string | null; slot: number | null; submitted_at: string };

export default function SvipReviewPage() {
  const { token } = useAdminAuth();
  const { toast, toastNode } = useToasts();
  const { confirm, confirmNode } = useConfirm();
  const [isSuper, setIsSuper] = useState(false);
  const [liveMotion, setLiveMotion] = useState<Motion[]>([]);
  const [liveThemes, setLiveThemes] = useState<Theme[]>([]);
  const [motion, setMotion] = useState<Motion[]>([]);
  const [themes, setThemes] = useState<Theme[]>([]);
  const [loading, setLoading] = useState(true);
  const [reason, setReason] = useState<Record<string, string>>({});

  async function load() {
    if (!token) return;
    setLoading(true);
    try {
      const res = await api<any>('/admin/svip/review', token);
      setMotion(res.data?.motion ?? []);
      setThemes(res.data?.themes ?? []);
      if (atLeast(readTier(), 'superadmin')) {
        setIsSuper(true);
        const live = await api<any>('/admin/svip/review/live', token);
        setLiveMotion(live.data?.motion ?? []);
        setLiveThemes(live.data?.themes ?? []);
      }
    } catch (err) {
      toast('error', errorText(err, 'Could not load the review list'));
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  async function act(path: string, key: string, ok: string, body?: object) {
    try {
      await api(`/admin/svip/review/${path}`, token, { method: 'POST', body: JSON.stringify(body ?? {}) });
      toast('success', ok);
      await load();
    } catch (err) {
      toast('error', errorText(err, 'Failed'));
    }
    setReason((r) => ({ ...r, [key]: '' }));
  }

  function removeLive(path: string, title: string, message: string) {
    confirm({
      title,
      message,
      confirmLabel: 'Remove',
      tone: 'danger',
      onConfirm: async () => {
        await api(`/admin/svip/review/${path}`, token, { method: 'POST', body: JSON.stringify({}) });
        toast('success', 'Removed');
        await load();
      },
    });
  }

  const who = (w: Who) => `${w.name ?? 'Member'} · ID ${w.display_id ?? w.user_id}`;

  return (
    <main className="cp-page">
      <PageHeader
        title="SVIP 3 review"
        subtitle="Animated profile pictures and custom room themes wait here. Members see them only after you approve. A rejected one can be sent again."
      />

      <section className="cp-card">
        <div className="cp-summary"><strong>{motion.length}</strong> animated pictures waiting</div>
        {loading && motion.length === 0 ? <p>Loading…</p> : motion.length === 0 ? <p>Nothing waiting.</p> : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 16 }}>
            {motion.map((m) => {
              const key = `m${m.user_id}`;
              return (
                <div key={key} className="cp-card">
                  {m.url && (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={m.url} alt="" style={{ width: '100%', aspectRatio: '1 / 1', objectFit: 'cover', borderRadius: '50%' }} />
                  )}
                  <div style={{ margin: '8px 0' }}>{who(m)}</div>
                  <input
                    value={reason[key] ?? ''}
                    onChange={(e) => setReason((r) => ({ ...r, [key]: e.target.value }))}
                    placeholder="Reason (if rejecting)"
                    maxLength={200}
                    style={{ width: '100%', marginBottom: 8 }}
                  />
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button type="button" className="cp-btn cp-btn-primary" onClick={() => void act(`motion/${m.user_id}/approve`, key, 'Approved')}>Approve</button>
                    <button type="button" className="cp-btn cp-btn-danger-soft" onClick={() => void act(`motion/${m.user_id}/reject`, key, 'Rejected', { reason: reason[key] })}>Reject</button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="cp-card">
        <div className="cp-summary"><strong>{themes.length}</strong> custom room themes waiting</div>
        {loading && themes.length === 0 ? <p>Loading…</p> : themes.length === 0 ? <p>Nothing waiting.</p> : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: 16 }}>
            {themes.map((t) => {
              const key = `t${t.id}`;
              return (
                <div key={key} className="cp-card">
                  {t.url && (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={t.url} alt={t.name} style={{ width: '100%', maxHeight: 360, objectFit: 'contain', borderRadius: 12, background: '#111' }} />
                  )}
                  <div style={{ margin: '8px 0' }}><strong>{t.name}</strong> · slot {t.slot}<br />{who(t)}</div>
                  <input
                    value={reason[key] ?? ''}
                    onChange={(e) => setReason((r) => ({ ...r, [key]: e.target.value }))}
                    placeholder="Reason (if rejecting)"
                    maxLength={200}
                    style={{ width: '100%', marginBottom: 8 }}
                  />
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button type="button" className="cp-btn cp-btn-primary" onClick={() => void act(`themes/${t.id}/approve`, key, 'Approved')}>Approve</button>
                    <button type="button" className="cp-btn cp-btn-danger-soft" onClick={() => void act(`themes/${t.id}/reject`, key, 'Rejected', { reason: reason[key] })}>Reject</button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {isSuper && (
        <section className="cp-card">
          <div className="cp-summary"><strong>{liveMotion.length}</strong> animated pictures live · <strong>{liveThemes.length}</strong> custom themes live (super admin: remove if needed)</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: 16 }}>
            {liveMotion.map((m) => (
              <div key={`lm${m.user_id}`} className="cp-card">
                {m.url && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={m.url} alt="" style={{ width: '100%', aspectRatio: '1 / 1', objectFit: 'cover', borderRadius: '50%' }} />
                )}
                <div style={{ margin: '8px 0' }}>{who(m)}</div>
                <button type="button" className="cp-btn cp-btn-danger-soft" onClick={() => removeLive(`motion/${m.user_id}/remove`, 'Remove this animated picture?', `${who(m)} goes back to the normal photo. They can send a new one.`)}>Remove</button>
              </div>
            ))}
            {liveThemes.map((t) => (
              <div key={`lt${t.id}`} className="cp-card">
                {t.url && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={t.url} alt={t.name} style={{ width: '100%', maxHeight: 260, objectFit: 'contain', borderRadius: 12, background: '#111' }} />
                )}
                <div style={{ margin: '8px 0' }}><strong>{t.name}</strong> · slot {t.slot}<br />{who(t)}</div>
                <button type="button" className="cp-btn cp-btn-danger-soft" onClick={() => removeLive(`themes/${t.id}/remove`, 'Remove this theme?', 'Rooms using it go back to the default. The member keeps the slot used (they cannot add a new one).')}>Remove</button>
              </div>
            ))}
            {liveMotion.length + liveThemes.length === 0 && <p>Nothing live.</p>}
          </div>
        </section>
      )}
      {confirmNode}
      {toastNode}
    </main>
  );
}
