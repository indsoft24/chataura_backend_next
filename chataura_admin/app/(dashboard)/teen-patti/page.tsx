'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useAdminAuth } from '@/hooks/useAdminAuth';
import { Field, PageHeader, Switch } from '@/components/admin-ui';

type Settings = {
  teen_patti_enabled: boolean;
  teen_patti_house_edge_pct: number;
  teen_patti_max_round_bet: number;
  teen_patti_chips: number[];
  rtp_pct: number;
};
type Day = { day: string; bets: number; payout: number; players: number; rounds: number; rtp: number };

/** 3 Patti Showdown — three hands A, B, C are dealt by the server each round. */
export default function TeenPattiPage() {
  const { token } = useAdminAuth();
  const [enabled, setEnabled] = useState(false);
  const [edge, setEdge] = useState('10');
  const [maxBet, setMaxBet] = useState('10000000');
  const [chips, setChips] = useState<string[]>(['1000', '5000', '10000', '50000']);
  const [days, setDays] = useState<Day[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const apply = (s: Settings) => {
    setEnabled(s.teen_patti_enabled);
    setEdge(String(s.teen_patti_house_edge_pct));
    setMaxBet(String(s.teen_patti_max_round_bet));
    setChips(s.teen_patti_chips.map(String));
  };

  const load = useCallback(async () => {
    if (!token) return;
    apply((await api<{ data: Settings }>('/admin/teen-patti', token)).data);
    setDays((await api<{ data: { days: Day[] } }>('/admin/teen-patti/stats', token)).data.days);
  }, [token]);

  useEffect(() => {
    void load().catch((e) => setMsg({ ok: false, text: String(e?.message ?? e) }));
  }, [load]);

  async function save() {
    setBusy(true);
    try {
      const res = await api<{ data: Settings }>('/admin/teen-patti', token!, {
        method: 'PUT',
        body: JSON.stringify({
          teen_patti_enabled: enabled,
          teen_patti_house_edge_pct: Number(edge),
          teen_patti_max_round_bet: Number(maxBet),
          teen_patti_chips: chips.map(Number),
        }),
      });
      apply(res.data);
      setMsg({ ok: true, text: 'Saved. The next round uses these values.' });
    } catch (e: any) {
      setMsg({ ok: false, text: `Save failed: ${e?.message ?? e}` });
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="cp-page">
      <PageHeader title="3 Patti Showdown" subtitle="A shared 20-second round in the room games list. Three hands are dealt by the server; players bet chips on the hand they think wins (Trail > Pure sequence > Sequence > Colour > Pair > High card). A winning chip pays 3x minus the house edge." />
      {msg && <div className={`cp-alert is-flush ${msg.ok ? 'is-success' : ''}`} style={{ marginBottom: 14 }}>{msg.text}</div>}
      <section className="cp-card">
        <div className="cp-card-head"><div><h2>Settings</h2></div></div>
        <div className="cp-card-body">
          <div className="cp-toggle-row">
            <div>
              <div className="cp-toggle-title">3 Patti Showdown</div>
              <div className={`cp-toggle-hint ${enabled ? 'tone-green' : 'tone-red'}`}>
                {enabled ? 'On — players can bet' : 'Off — betting is refused'}
              </div>
            </div>
            <Switch label="3 Patti Showdown enabled" checked={enabled} onChange={setEnabled} />
          </div>
          <div className="cp-form-grid is-2up">
            <Field label="House edge (%)" hint={`10 to 50. Players get back ${100 - (Number(edge) || 0)}% of all bets in the long run.`}>
              <input type="number" min={10} max={50} value={edge} onChange={(e) => setEdge(e.target.value)} />
            </Field>
            <Field label="Max bet per player per round (coins)" hint="Total of all chips one player can put in one round.">
              <input type="number" min={1000} value={maxBet} onChange={(e) => setMaxBet(e.target.value)} />
            </Field>
          </div>
          <h3 style={{ margin: '18px 0 6px' }}>Bet chips</h3>
          <p className="cp-toggle-hint">Four amounts shown in the game, each bigger than the last (100 to 100,000,000).</p>
          <div className="cp-form-grid is-2up">
            {chips.map((c, i) => (
              <Field key={i} label={`Chip ${i + 1} (coins)`}>
                <input type="number" min={100} value={c} onChange={(e) => setChips(chips.map((x, j) => (j === i ? e.target.value : x)))} />
              </Field>
            ))}
          </div>
          <div className="cp-form-actions">
            <button type="button" className="cp-btn cp-btn-primary cp-btn-lg" onClick={save} disabled={busy}>
              {busy ? 'Working…' : 'Save'}
            </button>
          </div>
        </div>
      </section>

      <section className="cp-card" style={{ marginTop: 16 }}>
        <div className="cp-card-head"><div><h2>Last 7 days (IST)</h2></div></div>
        <div className="cp-card-body">
          <table className="cp-table">
            <thead><tr><th>Day</th><th>Rounds</th><th>Players</th><th>Bets</th><th>Paid out</th><th>Return</th></tr></thead>
            <tbody>
              {days.length === 0 && <tr><td colSpan={6}>No rounds yet.</td></tr>}
              {days.map((d) => (
                <tr key={d.day}>
                  <td>{d.day}</td><td>{d.rounds}</td><td>{d.players}</td>
                  <td>{d.bets.toLocaleString()}</td><td>{d.payout.toLocaleString()}</td><td>{d.rtp}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </main>
  );
}
