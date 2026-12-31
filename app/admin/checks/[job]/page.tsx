'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { Plus } from 'lucide-react';
import { useIsSuperAdmin } from '@/app/admin/admin-bootstrap-context';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useToast } from '@/components/ui/toast';
import type { ConnectionView } from '@/lib/decisions/connections';
import type { RevisionView, SlotView } from '@/lib/decisions/config';
import { OPENROUTER_VENDORS, vendorOfModel } from '@/lib/decisions/companies';
import { JOBS, isJobId, type JobId } from '@/lib/decisions/jobs';
import type { DecisionScreen } from '@/lib/decisions/screen';
import type { SlotTest } from '@/lib/decisions/setup';
import { PAID_RETRIES, type DecisionSlotId } from '@/lib/decisions/types';
import { LoadError, LoadingRows, PageHeader, SectionHeader } from '../../components/ds';
import { Confirm, Dot, Field, Spinner, callDecisions, companyName, day, modelOf, money, problemLine, scoreLine, testProblem, useDecisionScreen, useDraft, type Failure } from '../shared';
import { AddSheet } from '../add-sheet';
import { useDecisionWords } from '../words';

const card = 'grid min-w-0 gap-2.5 rounded-[14px] border border-border bg-card px-3.5 py-3';

/** One change to each of several checks, in order, stopping at the first that is refused. */
type Change = (calls: Array<{ url: string; body: object; method?: 'POST' | 'PATCH' }>) => Promise<boolean>;
const slotCall = (slot: DecisionSlotId, body: object) => ({ url: `/api/admin/decisions/${slot}`, body });

/** How sure the setting in use asks an answer to be, as a whole percentage; null when the company gives no confidence. */
const surePercent = (revision: RevisionView) => {
  const calibration = revision.calibration;
  if (!calibration) return null;
  return Math.round(('passAt' in calibration ? calibration.passAt : calibration.sendAt) * 100);
};

function Sure({ slot, live, label, change, busy }: { slot: DecisionSlotId; live: RevisionView; label: string; change: Change; busy: boolean }) {
  const { w } = useDecisionWords();
  const percent = surePercent(live);
  const [sure, setSure, changed] = useDraft(percent === null ? '' : String(percent));
  if (percent === null) return null;
  return (
    <Field label={label} hint={w.sureHint} mode="numeric" value={sure} onChange={setSure} changed={changed} busy={busy}
      onSave={() => void change([slotCall(slot, { action: 'sure', revisionId: live.id, sure: Number(sure) / 100 })])} />
  );
}

function PerMinute({ screen, change, busy }: { screen: DecisionScreen; change: Change; busy: boolean }) {
  const { w } = useDecisionWords();
  const [value, setValue, changed] = useDraft(String(screen.voicePerMinute.value));
  return (
    <Field label={w.perMinute} hint={screen.voicePerMinute.typed ? undefined : w.standard(screen.voicePerMinute.value)} mode="numeric" value={value} onChange={setValue} changed={changed} busy={busy}
      onSave={() => void change([{ url: '/api/admin/meter-settings', method: 'PATCH', body: { voiceCallsPerMinute: value.trim() === '' ? null : Number(value) } }])} />
  );
}

function Retries({ view, change, busy }: { view: SlotView; change: Change; busy: boolean }) {
  const { w } = useDecisionWords();
  const [value, setValue, changed] = useDraft(String(view.spend.paidRejectRetries ?? PAID_RETRIES));
  return (
    <Field label={w.retries} hint={view.spend.paidRejectRetries === null ? w.standard(PAID_RETRIES) : undefined} mode="numeric" value={value} onChange={setValue} changed={changed} busy={busy}
      onSave={() => void change(JOBS.community.map((slot) => slotCall(slot, { action: 'limits', paidRejectRetries: value.trim() === '' ? null : Number(value) })))} />
  );
}

/** Try a connected model, and for community pages optionally a second one asked when the first is unsure. */
function TryCard({ job, screen, onTried }: { job: JobId; screen: DecisionScreen; onTried: () => void }) {
  const { w, dir, locale } = useDecisionWords();
  const [picked, setPicked] = useState('');
  const connection = screen.connections.find((item) => item.id === picked) ?? screen.connections[0];
  const [pickedSecond, setSecond] = useState('none');
  // A second model removed since it was picked, or now the first, is none
  const second = screen.connections.some((item) => item.id === pickedSecond && item.id !== connection?.id) ? pickedSecond : 'none';
  const [running, setRunning] = useState(false);
  const [tried, setTried] = useState<{ id: string; tests: SlotTest[] } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  // A result is shown only beside the model it was for
  const tests = tried && tried.id === connection?.id ? tried.tests : [];
  if (!connection) return <p className="text-sm text-muted-foreground">{w.tryNone}</p>;
  const costs = JOBS[job].map((slot) => screen.testMicros[connection.id]?.[slot] ?? 0);
  const ceiling = costs.reduce((sum, cost) => sum + cost, 0);
  const label = (item: ConnectionView) => <bdi>{companyName(w, item.company)} · {item.name}</bdi>;

  async function run() {
    setRunning(true);
    setFailure(null);
    setTried(null);
    const answer = await callDecisions<{ tests: SlotTest[] }>('/api/admin/decisions', {
      action: 'try', connectionId: connection.id, jobs: [job], ...(job === 'community' && second !== 'none' && { secondId: second }),
    });
    setRunning(false);
    onTried();
    if (answer.ok) setTried({ id: connection.id, tests: answer.data.tests });
    else setFailure(problemLine(w, answer));
  }

  return (
    <div className="grid gap-2.5" data-testid="try-model">
      <h3 className="text-sm font-semibold">{w.tryTitle}</h3>
      <div className="grid gap-1.5">
        <span id="try-model-label" className="text-sm font-medium">{w.model}</span>
        <Select value={connection.id} onValueChange={(next) => { setPicked(next); setFailure(null); if (next === pickedSecond) setSecond('none'); }} dir={dir}>
          <SelectTrigger aria-labelledby="try-model-label" className="h-11 rounded-xl px-3 text-[15px]"><SelectValue /></SelectTrigger>
          <SelectContent>{screen.connections.map((item) => <SelectItem key={item.id} value={item.id}>{label(item)}</SelectItem>)}</SelectContent>
        </Select>
      </div>
      {job === 'community' && screen.connections.length > 1 && (
        <div className="grid gap-1.5">
          <span id="second-model-label" className="text-sm font-medium">{w.second}</span>
          <Select value={second} onValueChange={setSecond} dir={dir}>
            <SelectTrigger aria-labelledby="second-model-label" className="h-11 rounded-xl px-3 text-[15px]"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="none">{w.noSecond}</SelectItem>
              {screen.connections.filter((item) => item.id !== connection.id).map((item) => <SelectItem key={item.id} value={item.id}>{label(item)}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        {w.testNote} {connection.company === 'own' ? w.freeOwn : w.spends(companyName(w, connection.company))}
        {ceiling > 0 && second === 'none' && <> {w.atMost(money(ceiling, locale))}</>}
      </p>
      {tests.filter((test) => !test.passed).map((test) => (
        <p key={test.slot} role="alert" className="text-sm text-destructive">{w.failedTest(connection.name)} {testProblem(w, test.problem)}</p>
      ))}
      {failure && <p role="alert" className="text-sm text-destructive">{failure}</p>}
      <Button className="h-11 justify-self-start px-5" disabled={running} onClick={() => void run()}>
        <Spinner busy={running} />
        {running ? w.trying_ : w.tryIt(connection.name)}
      </Button>
    </div>
  );
}

function Comparison({ views }: { views: SlotView[] }) {
  const { w, locale } = useDecisionWords();
  const tried = views.filter((view) => view.candidate);
  const scores = { live: tried.map((view) => view.live?.validation?.score ?? null), candidate: tried.map((view) => view.candidate?.validation?.score ?? null) };
  const hasLive = scores.live.some(Boolean);
  const total = (list: typeof scores.live, value: 'medianMs' | 'costMicros') => {
    const counted = list.filter((score): score is NonNullable<typeof score> => !!score);
    if (!counted.length) return null;
    return value === 'medianMs' ? Math.max(...counted.map((score) => score.medianMs)) : counted.reduce((sum, score) => sum + score.costMicros, 0);
  };
  const rows: Array<[string, (list: typeof scores.live) => string | null]> = [
    [w.rightLines, (list) => scoreLine(w, list)],
    [w.usualWait, (list) => { const ms = total(list, 'medianMs'); return ms === null ? null : `${(ms / 1000).toLocaleString(locale, { maximumFractionDigits: 1, minimumFractionDigits: 1 })} ${w.seconds}`; }],
    [w.testCost, (list) => { const cost = total(list, 'costMicros'); return cost === null ? null : money(cost, locale); }],
  ];
  return (
    <table className="w-full text-[13px] tabular-nums">
      <thead>
        <tr className="text-muted-foreground">
          <th className="py-1 text-start font-medium">{w.example}</th>
          {hasLive && <th className="py-1 text-end font-medium">{w.inUse}</th>}
          <th className="py-1 text-end font-medium">{w.trying}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([label, show]) => (
          <tr key={label} className="border-t border-border">
            <th scope="row" className="py-1.5 text-start font-normal">{label}</th>
            {hasLive && <td className="py-1.5 text-end"><bdi>{show(scores.live) ?? '–'}</bdi></td>}
            <td className="py-1.5 text-end"><bdi>{show(scores.candidate) ?? '–'}</bdi></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Job({ job, screen, reload }: { job: JobId; screen: DecisionScreen; reload: () => void }) {
  const { w, dir, lang, locale } = useDecisionWords();
  const { addToast } = useToast();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [asking, setAsking] = useState<'watch' | 'back' | null>(null);
  const [removing, setRemoving] = useState<ConnectionView | null>(null);
  const [adding, setAdding] = useState(false);
  // Each opening is a new sheet, so nothing typed before is still in it
  const [opening, setOpening] = useState(0);
  const views = JOBS[job].flatMap((slot) => screen.slots.filter((view) => view.slot === slot));
  const words = w.jobs[job];
  const [main] = views;
  const live = main?.live ?? null;
  const resting = screen.resting[job];
  const tried = views.filter((view) => view.candidate);
  const candidate = tried[0]?.candidate ?? null;
  const back = views.filter((view) => view.rollbackTo);
  const sentRows = job === 'voice' ? w.voiceSent : w.pageSent;

  const change: Change = async (calls) => {
    setBusy(true);
    setFailure(null);
    let refused: Failure | null = null;
    for (const { url, body, method } of calls) {
      const answer = await callDecisions(url, body, method ?? 'POST');
      if (!answer.ok) {
        refused = answer;
        break;
      }
    }
    setBusy(false);
    reload();
    if (refused) {
      setFailure(problemLine(w, refused));
      return false;
    }
    addToast({ description: w.saved, variant: 'success', duration: 2500 });
    return true;
  };

  const liveSince = live && (main.events.find((event) => event.revisionId === live.id && ['promote', 'rollback', 'sure'].includes(event.action))?.createdAt ?? live.validatedAt);
  // OpenRouter passes the words on, so the model's maker is sent them too
  const receiversOf = (connection: ConnectionView) => {
    const maker = connection.company === 'openrouter' ? OPENROUTER_VENDORS[vendorOfModel(connection.model)] : undefined;
    return [companyName(w, connection.company), ...(maker ? [companyName(w, maker)] : [])].join(' · ');
  };
  const companyOfRevision = (revision: RevisionView) => {
    const { connection } = modelOf(screen.connections, revision);
    return connection ? companyName(w, connection.company) : '';
  };
  const sentTo = (id: string) => {
    const connection = screen.connections.find((item) => item.id === id);
    return connection ? receiversOf(connection) : '';
  };
  // Everyone who is sent real content today: each model in use, its second model, and one tried on real pages
  const receivers = [...new Set(views.flatMap((view) => [
    view.live && sentTo(view.live.providerId),
    view.live?.fallback && sentTo(view.live.fallback.providerId),
    view.watching && view.candidate && sentTo(view.candidate.providerId),
    view.watching && view.candidate?.fallback && sentTo(view.candidate.fallback.providerId),
  ]).flatMap((names) => (names ? names.split(' · ') : [])))];
  const second = live?.fallback ? screen.connections.find((item) => item.id === live.fallback!.providerId) : undefined;
  const secondAt = live?.calibration && 'passAt' in live.calibration ? Math.round((live.calibration.secondPassAt ?? live.calibration.passAt) * 100) : null;

  return (
    <div className="grid min-w-0 gap-4" dir={dir} lang={lang}>
      <PageHeader title={words.name} context={<span className="text-sm text-muted-foreground">{words.asks}</span>} />
      {failure && <p role="alert" className="text-sm text-destructive">{failure}</p>}

      <section className={card} data-testid="in-use">
        <h2 className="flex items-center gap-2 text-sm font-semibold">{live && <Dot tone={resting ? 'trying' : 'on'} />}{w.inUse}</h2>
        {live ? (
          <div>
            <p className="text-base font-semibold"><bdi>{modelOf(screen.connections, live).name}</bdi></p>
            <p className="text-sm text-muted-foreground">
              <bdi>{companyOfRevision(live)}</bdi>
              {liveSince && <> · {w.since(day(liveSince, locale))}</>}
            </p>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">{words.none}</p>
        )}
        {resting && (
          <div data-testid="resting">
            <p className="text-sm font-semibold text-amber-700 dark:text-amber-300">{w.resting}</p>
            {/* An overcharge has its own line below */}
            {resting.problem !== 'overcharged' && <p className="text-sm text-muted-foreground">{resting.problem ? w.problems[resting.problem] : w.nothingToDo}</p>}
          </div>
        )}
        {views.some((view) => view.overcharged) && <p role="alert" className="text-sm text-destructive">{w.overcharged}</p>}
        {job === 'community' && <p className="text-xs text-muted-foreground">{w.pageLimits}</p>}
      </section>

      {candidate && (
        <section className={card} data-testid="trying">
          <h2 className="flex items-center gap-2 text-sm font-semibold"><Dot tone="trying" />{w.trying}</h2>
          <div>
            <p className="text-base font-semibold"><bdi>{modelOf(screen.connections, candidate).name}</bdi></p>
            <p className="text-sm text-muted-foreground">
              <bdi>{companyOfRevision(candidate)}</bdi> · {tried.some((view) => view.watching) ? w.alsoReal : w.madeUpOnly}
            </p>
          </div>
          <Comparison views={views} />
          <div className="flex flex-wrap gap-2">
            <Button className="h-11 px-5" disabled={busy}
              onClick={() => void change([{ url: '/api/admin/decisions', body: { action: 'use', revisions: tried.map((view) => ({ slot: view.slot, revisionId: view.candidate!.id })) } }])}>
              {w.use(modelOf(screen.connections, candidate).name)}
            </Button>
            <Button variant="outline" className="h-11 px-5" disabled={busy}
              onClick={() => void change(tried.map((view) => slotCall(view.slot, { action: 'stop', revisionId: view.candidate!.id })))}>
              {w.stopTrying}
            </Button>
            {job === 'community' && !tried.some((view) => view.watching) && (
              <Button variant="outline" className="h-11 px-5" disabled={busy} onClick={() => setAsking('watch')}>{w.useReal}</Button>
            )}
          </div>
        </section>
      )}

      <section className="grid gap-3" aria-labelledby="decision-sees">
        <SectionHeader id="decision-sees" title={w.sees} />
        <div className={card}>
          <h3 className="text-xs font-semibold uppercase text-muted-foreground">
            {receivers.length ? w.sent(receivers.join(' · ')) : w.sentGeneric}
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
      </section>

      <details className={card} data-testid="more">
        <summary className="min-h-7 cursor-pointer">
          <strong className="text-[15px] font-semibold">{w.more}</strong>
          <span className="block text-xs text-muted-foreground">{w.moreHint}</span>
        </summary>
        <div className="grid gap-5 pt-3">
          <TryCard job={job} screen={screen} onTried={reload} />
          <Button variant="outline" className="h-11 justify-self-start px-5" onClick={() => { setOpening((value) => value + 1); setAdding(true); }}>
            <Plus size={16} aria-hidden="true" />
            {w.add}
          </Button>
          {main?.live && <Sure slot={main.slot} live={main.live} label={job === 'voice' ? w.sure : w.sureText} change={change} busy={busy} />}
          {second && secondAt !== null && (
            <p className="text-xs text-muted-foreground">
              {w.secondSure(second.name, secondAt)}
              {live?.validation?.secondScore && <> {w.secondRight(w.of(live.validation.secondScore.right, live.validation.secondScore.total))}</>}
            </p>
          )}
          {job === 'voice' ? <PerMinute screen={screen} change={change} busy={busy} /> : main && <Retries view={main} change={change} busy={busy} />}
          {back.length > 0 && (
            <Button variant="outline" className="h-11 justify-self-start px-5" disabled={busy} onClick={() => setAsking('back')}>{w.goBack}</Button>
          )}
          {screen.connections.length > 0 && (
            <div className="grid gap-2">
              <h3 className="text-xs font-semibold uppercase text-muted-foreground">{w.connected}</h3>
              {screen.connections.map((connection) => (
                <div key={connection.id} className="flex min-h-14 items-center gap-3">
                  <span className="grid min-w-0 flex-1">
                    <strong className="text-sm font-semibold"><bdi>{companyName(w, connection.company)}</bdi></strong>
                    <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]"><bdi>{connection.name}</bdi> · {w.key} <bdi>••••{connection.keyLast4}</bdi></span>
                  </span>
                  <Button variant="outline" className="h-11 px-4" onClick={() => { setFailure(null); setRemoving(connection); }}>{w.remove}</Button>
                </div>
              ))}
            </div>
          )}
        </div>
      </details>

      <AddSheet key={opening} open={adding} onClose={() => setAdding(false)} onChanged={reload} screen={screen} />

      <Confirm
        open={asking === 'watch' && !!candidate}
        title={candidate ? w.useRealTitle(modelOf(screen.connections, candidate).name) : ''}
        text={w.useRealText}
        go={w.useReal}
        cancel={w.cancel}
        busy={busy}
        failure={failure}
        onClose={() => setAsking(null)}
        onGo={async () => { if (await change(tried.map((view) => slotCall(view.slot, { action: 'watch', revisionId: view.candidate!.id })))) setAsking(null); }}
        dir={dir}
        lang={lang}
      />
      <Confirm
        open={asking === 'back' && back.length > 0}
        title={w.goBackTitle}
        text={back[0]?.rollbackTo ? w.goBackText(modelOf(screen.connections, back[0].rollbackTo).name) : ''}
        go={w.goBack}
        cancel={w.cancel}
        busy={busy}
        failure={failure}
        onClose={() => setAsking(null)}
        onGo={async () => { if (await change(back.map((view) => slotCall(view.slot, { action: 'rollback', revisionId: view.rollbackTo!.id })))) setAsking(null); }}
        dir={dir}
        lang={lang}
      />
      <Confirm
        open={!!removing}
        title={w.removeTitle(removing?.name ?? '')}
        text={w.removeText}
        go={w.remove}
        cancel={w.cancel}
        busy={busy}
        failure={failure}
        onClose={() => setRemoving(null)}
        onGo={async () => { if (removing && (await change([{ url: '/api/admin/decisions/connections', body: { action: 'remove', id: removing.id } }]))) setRemoving(null); }}
        dir={dir}
        lang={lang}
      />
    </div>
  );
}

export default function DecisionJobPage() {
  const params = useParams<{ job: string }>();
  const isSuperAdmin = useIsSuperAdmin();
  const replacePage = useReplacePage();
  const { w } = useDecisionWords();
  const job = isJobId(params.job) ? params.job : null;
  const { screen, failed, reload } = useDecisionScreen(isSuperAdmin && !!job);
  const away = !isSuperAdmin ? '/admin' : job ? null : '/admin/ai-providers';
  useEffect(() => {
    if (away) replacePage(away);
  }, [away, replacePage]);
  if (away || !job) return null;
  if (failed && !screen) return <LoadError label={w.loadError} retry={reload} />;
  if (!screen) return <LoadingRows label={w.title} rows={4} />;
  return (
    <div className="grid min-w-0 gap-4">
      {failed && <LoadError label={w.loadError} retry={reload} />}
      <Job job={job} screen={screen} reload={reload} />
    </div>
  );
}
