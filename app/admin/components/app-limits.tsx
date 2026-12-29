'use client';

import Link from 'next/link';
import { authenticatedFetch } from '@/lib/client-auth';
import { useEffect, useState } from 'react';
import { appFields, appKeys, moneyKey, effectiveDate, type AppKey, type AppValues, type AppVersion } from '@/lib/app-limit-values';

type View = { version: AppVersion; recommended: AppValues; history: AppVersion[]; rollout: number | null };
const endpoint = '/api/admin/app-limits';
const units = (key: AppKey, value: number) => moneyKey(key) ? value / 1_000_000 : value;
export const dollars = (value: number) => (value / 1_000_000).toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
const show = (k: AppKey, v: number | null) => v === null ? k === 'appUseMicros' ? 'List prices' : 'Not set' : moneyKey(k) ? dollars(v) : String(v);

export function AppLimits({ grants = false, onSaved }: { grants?: boolean; onSaved?: () => void }) {
  const [view, setView] = useState<View>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  async function load() {
    try {
      const r = await authenticatedFetch(endpoint, { cache: 'no-store' });
      if (!r.ok) throw new Error();
      const body = await r.json();
      // Anything that is not the limits is a failed read: the page around this card must still work
      if (!body?.version?.active) throw new Error();
      setView(body);
    } catch { setMessage('Could not read App limits. Refresh to try again.'); }
  }
  useEffect(() => { void load(); }, []);
  if (!view) return <p role="status">{message || 'Reading App limits…'}</p>;
  const { version, recommended } = view;
  const active = version.active;
  async function save(key: AppKey, text: string, verified: string[]) {
    const value = text.trim() === '' ? null : Math.round(Number(text) * (moneyKey(key) ? 1_000_000 : 1));
    setBusy(true);
    try {
      const r = await authenticatedFetch(endpoint, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: version.revision, patch: { [key]: value }, verified }) });
      if (!r.ok) throw new Error();
      setMessage('Recorded. Check the date below.');
      // Whoever shows this month against these amounts reads them again, so old figures never sit beside a new one
      onSaved?.();
      await load();
    } catch { setMessage('Could not confirm. Check the amount, dates and funding, then reload.'); }
    finally { setBusy(false); }
  }
  const now = new Date();
  const notice = active.noticeDays!;
  return <section className="grid gap-3 rounded-xl border p-4" aria-label={grants ? 'Instant Apps grant' : 'App limits'}>
    <h3 className="text-base font-semibold">{grants ? 'Instant Apps monthly default' : 'Apps'}</h3>
    <p className="text-sm">Earliest price change {effectiveDate('appUseMicros', null, 0, notice, now).toLocaleDateString('en-GB')}. Personal cuts start at renewal after notice.</p>
    {version.accountBudget && <p>The platform account sets the issuing budget. The separate rollout value is {show('rolloutBudgetMicros', view.rollout)}.</p>}
    {appKeys.filter(k => grants === (k === 'instantMonthlyMicros')).map(k => {
      const [label, , help] = appFields[k];
      const pending = version.pending.find(c => c.key === k);
      const current = active[k];
      const start = pending ? pending.after : current ?? recommended[k];
      const funds = k === 'rolloutBudgetMicros' ? ['Apps','computers'] : ['appUseMemberCeilingMicros','appUseCeilingMicros','appUseMicros','instantMonthlyMicros'].includes(k) ? ['Apps'] : [];
      return <form key={k + version.revision} className="flex flex-wrap items-center gap-3 border-t pt-3"
        onSubmit={e => { e.preventDefault(); void save(k, String(new FormData(e.currentTarget).get(k) ?? ''), funds); }}>
        <label className="min-w-48 flex-1 text-sm" htmlFor={'app-' + k}><strong>{label}</strong>
          <span className="block">{help}</span><span className="block text-xs text-muted-foreground">Current {show(k,current)} · Starting {show(k,recommended[k])}</span>
          {pending && <span className="block">Scheduled {show(k,pending.after)} on {pending.effective.slice(0,10)} UTC</span>}
        </label>
        {moneyKey(k) && <span>USD</span>}
        <input id={'app-' + k} name={k} type="number" min="0" step={moneyKey(k) ? '0.000001' : 1} required={k !== 'appUseMicros'}
          className="w-28 rounded border bg-background p-2" defaultValue={start === null ? '' : units(k,start)} readOnly={k === 'surchargePercent'} />
        {k !== 'surchargePercent' && <button className="rounded-md border px-3 py-2 text-sm" disabled={busy}>{funds.length ? 'Confirm funding checked for ' + funds.join(' and ') : 'Save'}</button>}
      </form>;
    })}
    {!grants && <Link className="underline" href="/admin/ai-providers/grants">Monthly Instant Apps credit on Grants · Starting {dollars(recommended.instantMonthlyMicros!)}</Link>}
    <p role="status">{message}</p>
    <details><summary>Recent dated changes</summary>{view.history.map(v => <div key={v.revision} className="my-2 text-sm">
      {v.changes.map(c => <p key={c.key}>{appFields[c.key][0]} · {show(c.key,c.before)} → {show(c.key,c.after)} · effective {c.effective.slice(0,10)} UTC · {v.actor} on {v.at.slice(0,10)}</p>)}
    </div>)}</details>
  </section>;
}
