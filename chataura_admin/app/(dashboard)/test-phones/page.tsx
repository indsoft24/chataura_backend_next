'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useAdminAuth } from '@/hooks/useAdminAuth';
import { EmptyRow, Field, PageHeader, SkeletonRows, errorText, useConfirm, useToasts } from '@/components/admin-ui';

type Entry = {
  id: number;
  label: string;
  from_user_id: number | null;
  added_by: number;
  created_at: string;
  expires_at: string;
  removed_at: string | null;
  device: string;
  status: 'active' | 'expired' | 'removed' | 'invalid';
};
type UserDevice = { auth_device_id: number; device: string; has_second_id: boolean; last_seen_at: string };

const STATUS: Record<Entry['status'], string> = {
  active: 'Active',
  expired: 'Expired',
  removed: 'Removed',
  invalid: 'Not trusted (not added from this panel)',
};

export default function TestPhonesPage() {
  const { token } = useAdminAuth();
  const { toast, toastNode } = useToasts();
  const { confirm, confirmNode } = useConfirm();
  const [list, setList] = useState<Entry[]>([]);
  const [loading, setLoading] = useState(true);
  const [userId, setUserId] = useState('');
  const [devices, setDevices] = useState<UserDevice[] | null>(null);
  const [label, setLabel] = useState('');
  const [days, setDays] = useState(90);

  async function load() {
    if (!token) return;
    setLoading(true);
    try {
      const res = await api<any>('/admin/test-devices', token);
      setList(res.data ?? []);
    } catch (err) {
      toast('error', errorText(err, 'Could not load test phones'));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  async function lookup() {
    if (!token || !/^\d+$/.test(userId.trim())) return toast('error', 'Enter the numeric account id');
    try {
      const res = await api<any>(`/admin/test-devices/user-devices?user_id=${userId.trim()}`, token);
      setDevices(res.data ?? []);
    } catch (err) {
      toast('error', errorText(err, 'Could not load phones'));
    }
  }

  async function add(d: UserDevice) {
    if (!token) return;
    if (!label.trim()) return toast('error', 'Give the phone a name first');
    try {
      await api('/admin/test-devices', token, {
        method: 'POST',
        body: JSON.stringify({ auth_device_id: d.auth_device_id, label: label.trim(), days }),
      });
      toast('success', 'Test phone added');
      setLabel('');
      await load();
    } catch (err) {
      toast('error', errorText(err, 'Could not add the phone'));
    }
  }

  function remove(e: Entry) {
    confirm({
      title: 'Remove this test phone?',
      message: `"${e.label}" will follow the normal phone rules again.`,
      confirmLabel: 'Remove',
      tone: 'danger',
      onConfirm: async () => {
        await api(`/admin/test-devices/${e.id}`, token, { method: 'DELETE' });
        toast('success', 'Test phone removed');
        await load();
      },
    });
  }

  const active = list.filter((e) => e.status === 'active').length;

  return (
    <main className="cp-page">
      <PageHeader
        title="Test Phones"
        subtitle="Team phones for testing. On these phones the phone rules are off: more than the allowed accounts per phone, and invite codes work for every account on the phone. Device ban, Play Integrity and the 7-day invite limit still apply. Superadmin only; each entry expires."
      />

      <section className="cp-card">
        <div className="cp-toolbar">
          <Field label="Account id that logged in on the phone">
            <input value={userId} onChange={(e) => setUserId(e.target.value)} placeholder="e.g. 1641" />
          </Field>
          <button type="button" className="cp-btn cp-btn-ghost" onClick={() => void lookup()}>Show phones</button>
          <Field label="Phone name">
            <input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={80} placeholder="e.g. Rahul test phone" />
          </Field>
          <Field label="Valid for">
            <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
              <option value={30}>30 days</option>
              <option value={90}>90 days</option>
              <option value={180}>180 days</option>
            </select>
          </Field>
        </div>
        {devices && (
          <div className="cp-table-wrap">
            <table className="cp-table">
              <thead><tr><th className="cp-th">Phone</th><th className="cp-th">Last seen</th><th className="cp-th cp-num">Action</th></tr></thead>
              <tbody>
                {devices.length === 0 ? (
                  <EmptyRow cols={3} title="No phones recorded" hint="This account has not logged in on a phone yet." />
                ) : (
                  devices.map((d) => (
                    <tr key={d.auth_device_id} className="cp-row">
                      <td className="cp-td">{d.device}</td>
                      <td className="cp-td">{new Date(d.last_seen_at).toLocaleString()}</td>
                      <td className="cp-td cp-num">
                        {d.has_second_id ? (
                          <button type="button" className="cp-btn cp-btn-primary" onClick={() => void add(d)}>Add as test phone</button>
                        ) : (
                          <span className="cp-badge">Log in once with the latest app first</span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="cp-card">
        <div className="cp-summary"><strong>{active}</strong> active test phones (max 20)</div>
        <div className="cp-table-wrap">
          <table className="cp-table">
            <thead><tr><th className="cp-th">Name</th><th className="cp-th">Phone</th><th className="cp-th">From account</th><th className="cp-th">Added</th><th className="cp-th">Expires</th><th className="cp-th">Status</th><th className="cp-th cp-num">Action</th></tr></thead>
            <tbody>
              {loading && list.length === 0 ? (
                <SkeletonRows cols={7} />
              ) : list.length === 0 ? (
                <EmptyRow cols={7} title="No test phones" hint="Find an account above and add its phone." />
              ) : (
                list.map((e) => (
                  <tr key={e.id} className="cp-row">
                    <td className="cp-td">{e.label}</td>
                    <td className="cp-td">{e.device}</td>
                    <td className="cp-td">{e.from_user_id ?? '—'}</td>
                    <td className="cp-td">{new Date(e.created_at).toLocaleString()}</td>
                    <td className="cp-td">{new Date(e.expires_at).toLocaleDateString()}</td>
                    <td className="cp-td">{STATUS[e.status]}</td>
                    <td className="cp-td cp-num">
                      {e.status === 'active' || e.status === 'invalid' ? (
                        <button type="button" className="cp-btn cp-btn-ghost" onClick={() => remove(e)}>Remove</button>
                      ) : '—'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
      {confirmNode}
      {toastNode}
    </main>
  );
}
