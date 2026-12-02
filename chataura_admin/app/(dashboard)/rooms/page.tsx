'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useAdminAuth } from '@/hooks/useAdminAuth';
import { atLeast, readTier } from '@/lib/tier';
import { PageHeader, errorText, useConfirm, useDebouncedCommit, useToasts } from '@/components/admin-ui';

type Room = {
  id: string;
  room_id: string;
  title: string;
  cover_image_url: string | null;
  is_live: boolean;
  is_private: boolean;
  members: number;
  created_at: string;
  owner: { id: string; display_id: string | null; name: string | null; avatar_url: string | null };
};

export default function RoomsPage() {
  const { token } = useAdminAuth();
  const { toast, toastNode } = useToasts();
  const { confirm, confirmNode } = useConfirm();
  const [input, setInput] = useState('');
  const [q, setQ] = useState('');
  const [rooms, setRooms] = useState<Room[]>([]);
  const [loading, setLoading] = useState(true);
  const [canDelete, setCanDelete] = useState(false);
  const [zoom, setZoom] = useState<string | null>(null);

  useDebouncedCommit(input, setQ, 350);
  useEffect(() => setCanDelete(atLeast(readTier(), 'superadmin')), []);

  async function load() {
    if (!token) return;
    setLoading(true);
    try {
      const res = await api<any>(`/admin/rooms?q=${encodeURIComponent(q.trim())}`, token);
      setRooms(res.data?.rooms ?? []);
    } catch (err) {
      toast('error', errorText(err, 'Could not load rooms'));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, q]);

  function remove(r: Room) {
    confirm({
      title: `Delete room ${r.room_id}?`,
      message: `"${r.title}" will close now, everyone inside is removed and it leaves the app. This cannot be undone.`,
      confirmLabel: 'Delete room',
      tone: 'danger',
      onConfirm: async () => {
        await api(`/admin/rooms/${r.id}/delete`, token, { method: 'POST' });
        toast('success', `Room ${r.room_id} deleted`);
        await load();
      },
    });
  }

  return (
    <main className="cp-page">
      <PageHeader title="Rooms" subtitle="Type a room id, room name or the owner's account id. Tap a photo to see it big." />
      <section className="cp-card">
        <input
          autoFocus
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Search room id, name or owner id…"
          style={{ width: '100%', fontSize: 18, padding: '12px 14px' }}
        />
      </section>

      {loading && rooms.length === 0 ? (
        <section className="cp-card">Loading…</section>
      ) : rooms.length === 0 ? (
        <section className="cp-card">No rooms found{q ? ` for "${q}"` : ''}.</section>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 16 }}>
          {rooms.map((r) => (
            <section key={r.id} className="cp-card" style={{ opacity: r.is_live ? 1 : 0.55 }}>
              {r.cover_image_url ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={r.cover_image_url}
                  alt={r.title}
                  onClick={() => setZoom(r.cover_image_url)}
                  style={{ width: '100%', aspectRatio: '1 / 1', objectFit: 'cover', borderRadius: 12, cursor: 'zoom-in' }}
                />
              ) : (
                <div style={{ width: '100%', aspectRatio: '1 / 1', borderRadius: 12, background: '#eee', display: 'grid', placeItems: 'center' }}>No photo</div>
              )}
              <div style={{ marginTop: 10 }}>
                <strong>{r.title}</strong>
                <div>Room ID: <b>{r.room_id}</b></div>
                <div>Owner: {r.owner.name ?? '—'} ({r.owner.display_id ?? r.owner.id})</div>
                <div>
                  {r.is_live ? <span className="cp-badge">Live · {r.members} inside</span> : <span className="cp-badge">Ended</span>}
                  {r.is_private && <span className="cp-badge"> Private</span>}
                </div>
              </div>
              {canDelete && r.is_live && (
                <button type="button" className="cp-btn cp-btn-danger-soft" style={{ marginTop: 10, width: '100%' }} onClick={() => remove(r)}>
                  Delete room
                </button>
              )}
            </section>
          ))}
        </div>
      )}

      {zoom && (
        <div onClick={() => setZoom(null)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.8)', display: 'grid', placeItems: 'center', zIndex: 50, cursor: 'zoom-out' }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={zoom} alt="" style={{ maxWidth: '92vw', maxHeight: '92vh', borderRadius: 12 }} />
        </div>
      )}
      {confirmNode}
      {toastNode}
    </main>
  );
}
