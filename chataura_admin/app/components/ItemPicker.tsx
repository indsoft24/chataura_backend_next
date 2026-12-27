'use client';

import { useMemo, useState } from 'react';
import { Modal, Pager, SearchBox, useClientPager } from '@/components/admin-ui';

export type PickItem = {
  id: number;
  name: string;
  category?: string | null;
  image_url?: string | null;
  is_premium?: boolean;
  coin_cost?: number | string | null;
  level_required?: number;
};

const thumb = (it?: PickItem) =>
  it?.image_url ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={it.image_url} alt="" style={{ width: 40, height: 40, objectFit: 'contain', borderRadius: 6, background: '#0001' }} />
  ) : (
    <span style={{ width: 40, height: 40, borderRadius: 6, background: '#0001', display: 'inline-block' }} />
  );

/** A button showing the chosen item; opens a searchable, filterable, paged grid to pick one (or none). */
export function ItemPicker({ title, items, value, onChange, hidePremiumDefault }: {
  title: string;
  items: PickItem[];
  value: string;
  onChange: (id: string) => void;
  hidePremiumDefault?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [cat, setCat] = useState('');
  const [hidePremium, setHidePremium] = useState(!!hidePremiumDefault);
  const cur = items.find((i) => String(i.id) === value);
  const cats = useMemo(() => [...new Set(items.map((i) => i.category ?? '').filter(Boolean))].sort(), [items]);
  const list = useMemo(() => {
    const t = q.trim().toLowerCase();
    return items.filter(
      (i) => (!t || i.name.toLowerCase().includes(t) || String(i.id) === t) && (!cat || i.category === cat) && !(hidePremium && i.is_premium),
    );
  }, [items, q, cat, hidePremium]);
  const { pageItems, pagerProps } = useClientPager(list, `${q}|${cat}|${hidePremium}`, 12);

  return (
    <>
      <button type="button" className="cp-btn" onClick={() => setOpen(true)} style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 180 }}>
        {value ? thumb(cur) : null}
        <span>{value ? (cur?.name ?? `#${value} (off / missing)`) : 'None — choose'}</span>
      </button>
      {open && (
        <Modal title={title} size="xl" onClose={() => setOpen(false)} footer={<button type="button" className="cp-btn" onClick={() => { onChange(''); setOpen(false); }}>Give nothing</button>}>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 12, alignItems: 'center' }}>
            <SearchBox value={q} onChange={setQ} placeholder="Search name or id" />
            {cats.length > 1 && (
              <select value={cat} onChange={(e) => setCat(e.target.value)} aria-label="Category">
                <option value="">All categories</option>
                {cats.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            )}
            <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <input type="checkbox" checked={hidePremium} onChange={(e) => setHidePremium(e.target.checked)} /> Hide premium (shop) items
            </label>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 10 }}>
            {pageItems.map((i) => (
              <button
                key={i.id}
                type="button"
                className="cp-btn"
                onClick={() => { onChange(String(i.id)); setOpen(false); }}
                style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, padding: 10, textAlign: 'center', outline: String(i.id) === value ? '2px solid #3b82f6' : undefined }}
              >
                {thumb(i)}
                <b style={{ fontSize: 13 }}>{i.name}</b>
                <small>{[i.category, i.is_premium ? 'premium' : '', i.level_required ? `Lv ${i.level_required}` : ''].filter(Boolean).join(' · ') || '—'}</small>
              </button>
            ))}
            {pageItems.length === 0 && <p>Nothing matches.</p>}
          </div>
          <Pager {...pagerProps} />
        </Modal>
      )}
    </>
  );
}
