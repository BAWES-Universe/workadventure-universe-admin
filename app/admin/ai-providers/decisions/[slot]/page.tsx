'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { useParams } from 'next/navigation';
import { Loader2 } from 'lucide-react';
import { useIsSuperAdmin } from '@/app/admin/admin-bootstrap-context';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useToast } from '@/components/ui/toast';
import type { RevisionView, SlotView } from '@/lib/decisions/config';
import type { DecisionScreen } from '@/lib/decisions/screen';
import { isDecisionSlot, type DecisionSlotId } from '@/lib/decisions/types';
import { LoadError, LoadingRows, PageHeader, SectionHeader } from '../../../components/ds';
import { Confirm, Dot, callDecisions, companyName, day, modelOf, money, problemLine, useDecisionScreen } from '../shared';
import { useDecisionWords } from '../words';

type Change = (url: string, body: object, method?: 'POST' | 'PATCH') => Promise<boolean>;

const card = 'grid min-w-0 gap-2.5 rounded-[14px] border border-border bg-card px-3.5 py-3';

/** How sure the setting in use asks an answer to be, as a whole percentage; null when the company gives no confidence. */
const surePercent = (revision: RevisionView) => {
  const calibration = revision.calibration;
  if (!calibration) return null;
  return Math.round(('passAt' in calibration ? calibration.passAt : calibration.sendAt) * 100);
};

function Field({ label, hint, value, onChange, onSave, saveLabel, busy, changed, mode = 'decimal' }: {
  label: string; hint: ReactNode; value: string; onChange: (value: string) => void; onSave: () => void; saveLabel: string; busy: boolean; changed: boolean; mode?: 'decimal' | 'numeric';
}) {
  return (
    <form className="grid gap-1" onSubmit={(event) => { event.preventDefault(); onSave(); }}>
      <label className="grid gap-1.5 text-sm font-medium">
        {label}
        <span className="flex items-center gap-2">
          <Input className="h-11 w-40" dir="ltr" inputMode={mode} value={value} onChange={(event) => onChange(event.target.value)} />
          {changed && (
            <Button type="submit" variant="outline" className="h-11 px-4" disabled={busy}>{saveLabel}</Button>
          )}
        </span>
      </label>
      <span className="text-xs text-muted-foreground">{hint}</span>
    </form>
  );
}

/** A typed value that starts from what is saved and follows it when it changes. */
function useDraft(saved: string) {
  const [draft, setDraft] = useState<{ from: string; value: string }>({ from: saved, value: saved });
  const value = draft.from === saved ? draft.value : saved;
  return [value, (next: string) => setDraft({ from: saved, value: next }), value.trim() !== saved] as const;
}

function TryCard({ slot, view, screen, change, busy }: { slot: DecisionSlotId; view: SlotView; screen: DecisionScreen; change: Change; busy: boolean }) {
  const { w, dir, locale } = useDecisionWords();
  const usable = screen.connections.filter((connection) => slot !== 'picture-check' || connection.image);
  const [picked, setPicked] = useState('');
  const connection = usable.find((item) => item.id === picked) ?? usable[0];
  const [amount, setAmount] = useState('');
  const [running, setRunning] = useState(false);
  const ceiling = connection ? screen.testMicros[connection.id]?.[slot] : null;
  // The last test, when it did not pass: said here so the reason is not lost with the request
  const last = view.revisions[0];
  const failed = last && last.state === 'saved' && last.validation && !last.validation.passed ? last : null;
  const reason = failed?.validation?.tests.find((test) => !test.ok)?.code ?? '';
  const typed = /^\d+(\.\d{1,6})?$/.test(amount.trim()) && Number(amount) > 0;

  return (
    <section className={card} data-testid="try-model">
      <h2 className="text-sm font-semibold">{w.tryTitle}</h2>
      {!connection ? (
        <p className="text-sm text-muted-foreground">{w.tryNone}</p>
      ) : (
        <>
          {failed && (
            <p role="alert" className="text-sm text-destructive">
              {w.failedTest(modelOf(screen.connections, failed).name)} {w.problems[reason] ?? w.problems.other}
            </p>
          )}
          <div className="grid gap-1.5">
            <span id="try-model-label" className="text-sm font-medium">{w.model}</span>
            <Select value={connection.id} onValueChange={setPicked} dir={dir}>
              <SelectTrigger aria-labelledby="try-model-label" className="h-11 rounded-xl px-3 text-[15px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {usable.map((item) => (
                  <SelectItem key={item.id} value={item.id}><bdi>{companyName(w, item.company)} · {item.name}</bdi></SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <label className="grid gap-1.5 text-sm font-medium">
            {w.testMay}
            <Input className="h-11 w-40" dir="ltr" inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} />
          </label>
          <p className="text-xs text-muted-foreground">
            {w.emptyNoTest}. {connection.company === 'own' ? w.freeOwn : w.spends(companyName(w, connection.company))}
            {ceiling != null && connection.company !== 'own' && <> {w.atMost(money(ceiling, locale))}</>}
          </p>
          <Button
            className="h-11 justify-self-start px-5"
            disabled={!typed || busy}
            onClick={async () => {
              setRunning(true);
              await change(`/api/admin/decisions/${slot}`, { action: 'try', connectionId: connection.id, spendingLimit: amount.trim() });
              setRunning(false);
            }}
          >
            {running && <Loader2 size={16} className="animate-spin" aria-hidden="true" />}
            {running ? w.trying_ : w.tryIt(connection.name)}
          </Button>
        </>
      )}
    </section>
  );
}

function Comparison({ live, candidate }: { live: RevisionView | null; candidate: RevisionView }) {
  const { w, locale } = useDecisionWords();
  const scores = [live?.validation?.score, candidate.validation?.score];
  const rows: Array<[string, (score: NonNullable<(typeof scores)[number]>) => string]> = [
    [w.rightLines, (score) => w.of(score.right, score.total)],
    [w.usualWait, (score) => `${(score.medianMs / 1000).toLocaleString(locale, { maximumFractionDigits: 1, minimumFractionDigits: 1 })} ${w.seconds}`],
    [w.testCost, (score) => money(score.costMicros, locale)],
  ];
  return (
    <table className="w-full text-[13px] tabular-nums">
      <thead>
        <tr className="text-muted-foreground">
          <th className="py-1 text-start font-medium">{w.example}</th>
          {live && <th className="py-1 text-end font-medium">{w.inUse}</th>}
          <th className="py-1 text-end font-medium">{w.trying}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([label, show]) => (
          <tr key={label} className="border-t border-border">
            <th scope="row" className="py-1.5 text-start font-normal">{label}</th>
            {live && <td className="py-1.5 text-end"><bdi>{scores[0] ? show(scores[0]) : '–'}</bdi></td>}
            <td className="py-1.5 text-end"><bdi>{scores[1] ? show(scores[1]) : '–'}</bdi></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Limits({ slot, view, screen, change, busy }: { slot: DecisionSlotId; view: SlotView; screen: DecisionScreen; change: Change; busy: boolean }) {
  const { w, locale } = useDecisionWords();
  const voice = slot === 'voice-check';
  const asText = (value: number | null) => (value === null ? '' : String(value));
  const [perMinute, setPerMinute, minuteChanged] = useDraft(asText(screen.voiceLimits.perMinute));
  const [perDay, setPerDay, dayChanged] = useDraft(asText(screen.voiceLimits.perDay));
  const [budget, setBudget, budgetChanged] = useDraft(view.spend.budgetMicros === null ? '' : String(view.spend.budgetMicros / 1_000_000));
  const [retries, setRetries, retriesChanged] = useDraft(asText(view.spend.paidRejectRetries));
  const percent = view.live ? surePercent(view.live) : null;
  const [sure, setSure, sureChanged] = useDraft(asText(percent));

  const whole = (text: string) => (text.trim() === '' ? null : Number(text));
  const meter = (name: 'voiceCallsPerMinute' | 'voiceCallsPerDay', text: string) =>
    void change('/api/admin/meter-settings', { [name]: whole(text) }, 'PATCH');
  const spend = () =>
    void change(`/api/admin/decisions/${slot}`, { action: 'limits', budget: budget.trim() === '' ? null : budget.trim(), paidRejectRetries: whole(retries) });

  return (
    <div className="grid gap-3">
      <h3 className="text-xs font-semibold uppercase text-muted-foreground">{w.limits}</h3>
      {voice ? (
        <>
          <Field label={w.perMinute} hint={<>{w.emptyNoChecks} · {w.youType}</>} mode="numeric" value={perMinute} onChange={setPerMinute} changed={minuteChanged} busy={busy} saveLabel={w.save} onSave={() => meter('voiceCallsPerMinute', perMinute)} />
          <Field label={w.perDay} hint={<>{w.emptyNoChecks} · {w.youType}</>} mode="numeric" value={perDay} onChange={setPerDay} changed={dayChanged} busy={busy} saveLabel={w.save} onSave={() => meter('voiceCallsPerDay', perDay)} />
        </>
      ) : (
        <>
          <Field label={w.budget} hint={<>{w.emptyNoChecks} · <bdi>{w.spent(money(view.spend.spentMicros, locale))}</bdi></>} value={budget} onChange={setBudget} changed={budgetChanged} busy={busy} saveLabel={w.save} onSave={spend} />
          <Field label={w.retries} hint={w.emptyNone} mode="numeric" value={retries} onChange={setRetries} changed={retriesChanged} busy={busy} saveLabel={w.save} onSave={spend} />
        </>
      )}
      {view.live && percent !== null && (
        <Field
          label={w.sure}
          hint={<>{w.sureHint} · {view.events.some((event) => event.action === 'sure' && event.revisionId === view.live?.id) ? w.youType : w.sureFrom}</>}
          mode="numeric"
          value={sure}
          onChange={setSure}
          changed={sureChanged}
          busy={busy}
          saveLabel={w.save}
          onSave={() => void change(`/api/admin/decisions/${slot}`, { action: 'sure', revisionId: view.live?.id, sure: Number(sure) / 100 })}
        />
      )}
    </div>
  );
}

function Job({ slot, screen, reload }: { slot: DecisionSlotId; screen: DecisionScreen; reload: () => void }) {
  const { w, dir, lang, locale } = useDecisionWords();
  const { addToast } = useToast();
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<'watch' | 'back' | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const view = screen.slots.find((item) => item.slot === slot);
  if (!view) return null;
  const { live, candidate, rollbackTo } = view;
  const job = w.jobs[slot];

  const change: Change = async (url, body, method = 'POST') => {
    setBusy(true);
    setFailure(null);
    const answer = await callDecisions(url, body, method);
    setBusy(false);
    reload();
    if (!answer.ok) {
      setFailure(problemLine(w, answer));
      return false;
    }
    addToast({ description: w.saved, variant: 'success', duration: 2500 });
    return true;
  };
  const act = (body: object) => change(`/api/admin/decisions/${slot}`, body);

  const liveSince = live && (view.events.find((event) => event.revisionId === live.id && ['promote', 'rollback', 'sure'].includes(event.action))?.createdAt ?? live.validatedAt);
  const companyOfRevision = (revision: RevisionView) => {
    const { connection } = modelOf(screen.connections, revision);
    return connection ? companyName(w, connection.company) : '';
  };
  const sentRows = slot === 'voice-check' ? w.voiceSent : slot === 'discover-check' ? w.pageSent : w.pictureSent;
  const receiver = candidate ?? live;

  return (
    <div className="grid min-w-0 gap-4" dir={dir} lang={lang}>
      <PageHeader title={job.name} context={<span className="text-sm text-muted-foreground">{job.asks}</span>} />
      {failure && <p role="alert" className="text-sm text-destructive">{failure}</p>}

      <section className={card} data-testid="in-use">
        <h2 className="flex items-center gap-2 text-sm font-semibold">{live && <Dot tone="on" />}{w.inUse}</h2>
        {live ? (
          <div>
            <p className="text-base font-semibold"><bdi>{modelOf(screen.connections, live).name}</bdi></p>
            <p className="text-sm text-muted-foreground">
              <bdi>{companyOfRevision(live)}</bdi>
              {liveSince && <> · {w.since(day(liveSince, locale))}</>}
            </p>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">{job.none}</p>
        )}
      </section>

      {candidate ? (
        <section className={card} data-testid="trying">
          <h2 className="flex items-center gap-2 text-sm font-semibold"><Dot tone="trying" />{w.trying}</h2>
          <div>
            <p className="text-base font-semibold"><bdi>{modelOf(screen.connections, candidate).name}</bdi></p>
            <p className="text-sm text-muted-foreground">
              <bdi>{companyOfRevision(candidate)}</bdi> · {view.watching ? w.alsoReal : w.madeUpOnly}
            </p>
          </div>
          <Comparison live={live} candidate={candidate} />
          <div className="flex flex-wrap gap-2">
            <Button className="h-11 px-5" disabled={busy} onClick={() => void act({ action: 'promote', revisionId: candidate.id })}>
              {w.use(modelOf(screen.connections, candidate).name)}
            </Button>
            <Button variant="outline" className="h-11 px-5" disabled={busy} onClick={() => void act({ action: 'stop', revisionId: candidate.id })}>{w.stopTrying}</Button>
            {slot !== 'voice-check' && !view.watching && (
              <Button variant="outline" className="h-11 px-5" disabled={busy} onClick={() => setAsking('watch')}>{w.useReal}</Button>
            )}
          </div>
        </section>
      ) : (
        /* The card says how the test went itself: no "Saved" over one that did not pass */
        <TryCard slot={slot} view={view} screen={screen} change={async (url, body) => {
          setBusy(true);
          setFailure(null);
          const answer = await callDecisions(url, body);
          setBusy(false);
          reload();
          if (!answer.ok) setFailure(problemLine(w, answer));
          return answer.ok;
        }} busy={busy} />
      )}

      {rollbackTo && (
        <Button variant="outline" className="h-11 justify-self-start px-5" disabled={busy} onClick={() => setAsking('back')}>{w.goBack}</Button>
      )}

      <section className="grid gap-3" aria-labelledby="decision-sees">
        <SectionHeader id="decision-sees" title={w.sees} />
        <div className={card}>
          <h3 className="text-xs font-semibold uppercase text-muted-foreground">
            {receiver && companyOfRevision(receiver) ? w.sent(companyOfRevision(receiver)) : w.sentGeneric}
          </h3>
          <ul className="grid gap-2">
            {sentRows.map((row) => (
              <li key={row.title}>
                <p className="text-sm font-medium">{row.title}</p>
                <p className="text-xs text-muted-foreground">{row.text}</p>
              </li>
            ))}
          </ul>
        </div>
        <div className={card}>
          <Limits slot={slot} view={view} screen={screen} change={change} busy={busy} />
        </div>
      </section>

      <Confirm
        open={asking === 'watch' && !!candidate}
        title={candidate ? w.useRealTitle(modelOf(screen.connections, candidate).name) : ''}
        text={w.useRealText}
        go={w.useReal}
        cancel={w.cancel}
        busy={busy}
        failure={failure}
        onClose={() => setAsking(null)}
        onGo={async () => { if (candidate && (await act({ action: 'watch', revisionId: candidate.id }))) setAsking(null); }}
        dir={dir}
        lang={lang}
      />
      <Confirm
        open={asking === 'back' && !!rollbackTo}
        title={w.goBackTitle}
        text={rollbackTo ? w.goBackText(modelOf(screen.connections, rollbackTo).name) : ''}
        go={w.goBack}
        cancel={w.cancel}
        busy={busy}
        failure={failure}
        onClose={() => setAsking(null)}
        onGo={async () => { if (rollbackTo && (await act({ action: 'rollback', revisionId: rollbackTo.id }))) setAsking(null); }}
        dir={dir}
        lang={lang}
      />
    </div>
  );
}

export default function DecisionJobPage() {
  const params = useParams<{ slot: string }>();
  const isSuperAdmin = useIsSuperAdmin();
  const replacePage = useReplacePage();
  const { w } = useDecisionWords();
  const slot = isDecisionSlot(params.slot) ? params.slot : null;
  const { screen, failed, reload } = useDecisionScreen(isSuperAdmin && !!slot);
  const away = !isSuperAdmin ? '/admin' : slot ? null : '/admin/ai-providers';
  useEffect(() => {
    if (away) replacePage(away);
  }, [away, replacePage]);
  if (away || !slot) return null;
  if (failed && !screen) return <LoadError label={w.loadError} retry={reload} />;
  if (!screen) return <LoadingRows label={w.title} rows={4} />;
  return <Job slot={slot} screen={screen} reload={reload} />;
}
