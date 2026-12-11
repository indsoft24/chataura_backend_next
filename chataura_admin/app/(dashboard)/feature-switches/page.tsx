'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useAdminAuth } from '@/hooks/useAdminAuth';
import { FEATURE_SWITCHES, type SwitchItem as Item } from '@/lib/settings-pages';
import { PageHeader, Switch, errorText, useConfirm, useToasts } from '@/components/admin-ui';

const isOn = (it: Item, v: unknown) => (it.defaultOn ? v !== false : v === true);

export default function FeatureSwitchesPage() {
  const { token } = useAdminAuth();
  const { toast, toastNode } = useToasts();
  const { confirm, confirmNode } = useConfirm();
  const [values, setValues] = useState<Record<string, unknown> | null>(null);

  useEffect(() => {
    if (!token) return;
    api<any>('/admin/settings', token)
      .then((res) => setValues(res.data?.settings ?? {}))
      .catch((err) => toast('error', errorText(err, 'Failed to load switches')));
  }, [token, toast]);

  function flip(it: Item, on: boolean) {
    confirm({
      title: `Turn ${it.name} ${on ? 'on' : 'off'}?`,
      message: `${it.what} This changes the app for every user right away.`,
      confirmLabel: on ? 'Turn on' : 'Turn off',
      tone: on ? 'success' : 'danger',
      onConfirm: async () => {
        const res = await api<any>('/admin/settings', token!, { method: 'PATCH', body: JSON.stringify({ [it.key]: on }) });
        setValues(res.data?.settings ?? { ...values, [it.key]: on });
        toast('success', `${it.name} is now ${on ? 'ON' : 'OFF'}`);
      },
    });
  }

  return (
    <main className="cp-page">
      <PageHeader
        title="Feature switches"
        subtitle="Every on/off switch in one list. Simple ones flip here; the rest open their own page, where prices and prizes are set first."
      />
      {!values ? (
        <div className="cp-card"><div className="cp-card-body"><div className="cp-skeleton" /><div className="cp-skeleton" /></div></div>
      ) : (
        FEATURE_SWITCHES.map((g) => (
          <section key={g.title} className="cp-card" style={{ marginBottom: 16 }}>
            <div className="cp-card-head"><h3 style={{ margin: 0 }}>{g.title}</h3></div>
            <div className="cp-card-body" style={{ display: 'grid', gap: 10 }}>
              {g.items.map((it) => {
                const on = isOn(it, values[it.key]);
                return (
                  <div key={it.key} id={`set-${it.key}`} className="cp-toggle-row">
                    <div>
                      <div className="cp-toggle-title">
                        {it.name} <span className={`cp-badge ${on ? 'green' : ''}`}>{on ? 'On' : 'Off'}</span>
                      </div>
                      <div className="cp-toggle-hint">{it.what}</div>
                    </div>
                    {it.direct ? (
                      <Switch label={it.name} checked={on} onChange={(v) => flip(it, v)} />
                    ) : (
                      <Link href={it.page} className="cp-btn">Change →</Link>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        ))
      )}
      {confirmNode}
      {toastNode}
    </main>
  );
}
