'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useAdminAuth } from '@/hooks/useAdminAuth';
import { PageHeader, Switch } from '@/components/admin-ui';

/** Lucky Bag — host / co-host / room admins put coins in a bag; people in the room tap for a share. */
export default function LuckyBagPage() {
  const { token } = useAdminAuth();
  const [enabled, setEnabled] = useState(false);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    if (!token) return;
    const res = await api<{ data: { enabled: boolean } }>('/admin/lucky-bag', token);
    setEnabled(res.data.enabled);
    setSaved(res.data.enabled);
  }, [token]);

  useEffect(() => {
    void load().catch((e) => setMsg({ ok: false, text: String(e?.message ?? e) }));
  }, [load]);

  async function save() {
    setBusy(true);
    try {
      const res = await api<{ data: { enabled: boolean } }>('/admin/lucky-bag', token!, {
        method: 'PUT',
        body: JSON.stringify({ enabled }),
      });
      setSaved(res.data.enabled);
      setMsg({ ok: true, text: 'Saved.' });
    } catch (e: any) {
      setMsg({ ok: false, text: `Save failed: ${e?.message ?? e}` });
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="cp-page">
      <PageHeader title="Lucky Bag" subtitle="A room gift: the host, co-host or a room admin puts coins in a bag for a number of people and a time limit. People in the room tap it once for a random share (more if they gifted in the room). 20–25% and anything unclaimed goes back to the person who put it." />
      {msg && <div className={`cp-alert is-flush ${msg.ok ? 'is-success' : ''}`} style={{ marginBottom: 14 }}>{msg.text}</div>}
      <section className="cp-card">
        <div className="cp-card-head">
          <div><h2>Availability</h2></div>
          <div className="cp-actions">
            <button type="button" className="cp-btn cp-btn-primary" onClick={save} disabled={busy || enabled === saved}>
              {busy ? 'Working…' : 'Save'}
            </button>
          </div>
        </div>
        <div className="cp-card-body">
          <div className="cp-toggle-row">
            <div>
              <div className="cp-toggle-title">Lucky Bag</div>
              <div className={`cp-toggle-hint ${enabled ? 'tone-green' : 'tone-red'}`}>
                {enabled ? 'On — rooms can put Lucky Bags' : 'Off — nobody can put a new bag (an open bag runs until it ends)'}
              </div>
            </div>
            <Switch label="Lucky Bag enabled" checked={enabled} onChange={setEnabled} />
          </div>
        </div>
      </section>
    </main>
  );
}
