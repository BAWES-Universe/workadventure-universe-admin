'use client';

import Link from 'next/link';
import { authenticatedFetch } from '@/lib/client-auth';
import { useEffect, useState } from 'react';
import { appFields, appKeys, moneyKey, effectiveDate, type AppKey, type AppValues } from '@/lib/app-limit-values';

type View = Awaited<ReturnType<typeof import('@/lib/app-limits').readAppLimits>>;
const endpoint = '/api/admin/app-limits';
const units = (key: AppKey, value: number) => moneyKey(key) ? value / 1_000_000 : value;
export const dollars = (value: number) => (value / 1_000_000).toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
const show = (k: AppKey, v: number | null) => v === null ? k === 'appUseMicros' ? 'List prices' : 'Not set' : moneyKey(k) ? dollars(v) : String(v);

export function AppLimits({ grants = false, onSaved }: { grants?: boolean; onSaved?: () => void }) {
  const [view, setView] = useState<View>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [custom, setCustom] = useState(false);
  async function load(patch?: Partial<AppValues>) {
    try {
      const r = await authenticatedFetch(endpoint, patch ? { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({patch}) } : { cache: 'no-store' });
      if (!r.ok) throw new Error();
      const body = await r.json();
      // Anything that is not the limits is a failed read: the page around this card must still work
      if (!body?.version?.active || !body.card) throw new Error();
      setView(body);
      setCustom(!!patch);
    } catch { setMessage('Could not read App limits. Refresh to try again.'); }
  }
  useEffect(() => { void load(); }, []);
  if (!view) return <p role="status">{message || 'Reading App limits…'}</p>;
  const { version, recommended } = view;
  const active = version.active;
  const { card } = view;
  const { room, credit, plan } = card;
  async function preview(key: AppKey, text: string) {
    const value = text.trim() === '' ? null : Math.round(Number(text) * (moneyKey(key) ? 1_000_000 : 1));
    setMessage('');
    await load({ [key]: value });
    document.getElementById('app-plan')?.scrollIntoView?.();
  }
  async function confirmPlan(action: 'approve' | 'check') {
    setBusy(true);
    try {
      const r = await authenticatedFetch(endpoint, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: version.revision, patch: card.patch, custom, token: card.token, action }) });
      if (!r.ok) throw new Error();
      setMessage(action === 'check' ? 'Manual check recorded.' : 'Approval recorded.');
      // Whoever shows this month against these amounts reads them again, so old figures never sit beside a new one
      if (action !== 'check') onSaved?.();
      await load(action === 'check' && custom ? card.patch : undefined);
    } catch { setMessage('Could not confirm. Check the amount, dates and funding, then reload.'); }
    finally { setBusy(false); }
  }
  const now = new Date();
  const notice = active.noticeDays!;
  return <section className="grid gap-3 rounded-xl border p-4" aria-label={grants ? 'Instant Apps grant' : 'App limits'}>
    <h3 className="text-base font-semibold">{grants ? 'Instant Apps monthly default' : 'Apps'}</h3>
    <p className="text-sm">Earliest price change {effectiveDate('appUseMicros', null, 0, notice, now).toLocaleDateString('en-GB')}. Personal cuts start at renewal after notice.</p>
    {version.accountBudget && <p>The platform account sets the issuing budget. The separate rollout value is {show('rolloutBudgetMicros', view.rollout)}.</p>}
    <div id="app-plan" className="grid gap-2 rounded-lg border bg-muted/30 p-4 text-sm">
      <h4 className="font-semibold">Funding for {card.month} · {card.checked ? 'Verified on ' + card.checked.slice(0,10) : "Estimated from Orbit's records"}</h4>
      <p>{plan.eligible} eligible people · Quick connect per person {show('appUseMemberCeilingMicros',card.patch.appUseMemberCeilingMicros ?? active.appUseMemberCeilingMicros)} · Instant Apps {show('instantMonthlyMicros',card.patch.instantMonthlyMicros ?? active.instantMonthlyMicros)} per month</p>
      {room.hobby ? <p>Hobby has no recurring shared credit. The $2 credit is for Instant Apps only. Paid App calls are refused.</p> :
        <p>Pro includes {dollars(room.included)}. New quick connect reservations pause at {dollars(card.limit)}. Currently spendable {dollars(room.spendable)}.</p>}
      <dl className="grid grid-cols-[1fr_auto] gap-1 tabular-nums">
        {Object.entries({
          'Quick connect used or reserved':card.quick, 'Instant Apps used or reserved':card.instant,
          'Keyed use outside Limits':card.keyed, 'Account fees outside Limits':card.accounts,
          'Funded allocation before quick connect use':room.allocation,
          'Spendable before new money':room.beforeMoney,'Spendable under Limit':room.underLimit,
          'Shared credit remaining':room.remaining,'Extra quick connect funding':room.extra,
          'Issued this month':plan.issued,'Included replacements':plan.replacements,
          'Issuing budget needed':plan.budget,'Instant Apps only':credit.instant,'Computers only':credit.computers,
          'Flexible credit':credit.flexible,'Combined unspent and due':credit.combined,
          'Apps maximum':credit.appsMax,'Additional Apps credit needed':credit.appsGap,
          'Computer maximum':credit.computersMax,'Computer funding needed':credit.computerGap,
        }).map(([name,value]) => <div className="contents" key={name}><dt>{name}</dt><dd>{dollars(value)}</dd></div>)}
      </dl>
      <p>A flexible dollar can be spent only once. Both sources must cover its possible use. Actual credit spending cannot exceed the combined amount.</p>
      <p>Current issuing budget ({version.accountBudget ? 'platform account' : 'rollout'}) {show('rolloutBudgetMicros',active.rolloutBudgetMicros)}. It pauses new grants. Existing credit, holds and replacements stand.</p>
      <p>Direct calls this month {card.directCalls.toLocaleString('en')}.</p>
      {card.alerts.map(level => <p role="alert" key={level}>Shared spending has reached {level}% of the credit.</p>)}
      <strong>Receipt collisions this month · {card.collisions.length}</strong>
      {card.collisions.map((c,i) => <p role="alert" key={i}>A receipt matched another call at {c.at}. Check the pending uses.</p>)}
      {Object.entries(card.patch).map(([key,value]) => <strong key={key}>{appFields[key as AppKey][0]} → {show(key as AppKey,value)}</strong>)}
      {!!card.unknownComputer && <p>Some computer costs are unknown. Funding increases must wait.</p>}
      <div className="flex flex-wrap gap-2">
        {!card.checked && <button disabled={busy} className="rounded border p-2" onClick={() => void confirmPlan('check')}>I checked the dashboard or invoice and computer funds</button>}
        <button disabled={busy} className="rounded bg-primary p-2 text-primary-foreground" onClick={() => void confirmPlan('approve')}>Approve terms and sponsor each gap</button>
        <button disabled={busy} onClick={() => void load()}>Recalculate</button>
      </div>
      <p role="status">{message}</p>
    </div>
    {appKeys.filter(k => grants === (k === 'instantMonthlyMicros')).map(k => {
      const [label, , help] = appFields[k];
      const pending = version.pending.find(c => c.key === k);
      const current = active[k];
      const start = pending ? pending.after : current ?? recommended[k];
      return <form key={k + version.revision} className="flex flex-wrap items-center gap-3 border-t pt-3"
        onSubmit={e => { e.preventDefault(); void preview(k, String(new FormData(e.currentTarget).get(k) ?? '')); }}>
        <label className="min-w-48 flex-1 text-sm" htmlFor={'app-' + k}><strong>{label}</strong>
          <span className="block">{help}</span><span className="block text-xs text-muted-foreground">Current {show(k,current)} · Starting {show(k,recommended[k])}</span>
          {pending && <span className="block">Scheduled {show(k,pending.after)} on {pending.effective.slice(0,10)} UTC</span>}
        </label>
        {moneyKey(k) && <span>USD</span>}
        <input id={'app-' + k} name={k} type="number" min="0" step={moneyKey(k) ? '0.000001' : 1} required={k !== 'appUseMicros'}
          className="w-28 rounded border bg-background p-2" defaultValue={start === null ? '' : units(k,start)} readOnly={k === 'surchargePercent'} />
        {k !== 'surchargePercent' && <button className="rounded-md border px-3 py-2 text-sm" disabled={busy}>See proposal</button>}
      </form>;
    })}
    {!grants && <Link className="underline" href="/admin/ai-providers/grants">Monthly Instant Apps credit on Grants · Starting {dollars(recommended.instantMonthlyMicros!)}</Link>}
    <details><summary>Recent dated changes</summary>{view.history.map(v => <div key={v.revision} className="my-2 text-sm">
      {v.changes.map(c => <p key={c.key}>{appFields[c.key][0]} · {show(c.key,c.before)} → {show(c.key,c.after)} · effective {c.effective.slice(0,10)} UTC · {v.actor} on {v.at.slice(0,10)}</p>)}
    </div>)}</details>
  </section>;
}
