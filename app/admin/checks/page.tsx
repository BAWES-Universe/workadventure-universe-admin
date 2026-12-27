'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Mic, Plus, RefreshCw, ShieldCheck } from 'lucide-react';
import { useIsSuperAdmin } from '@/app/admin/admin-bootstrap-context';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { Button } from '@/components/ui/button';
import { JOBS, JOB_IDS, type JobId } from '@/lib/decisions/jobs';
import type { DecisionScreen } from '@/lib/decisions/screen';
import { LoadError, LoadingRows, PageHeader } from '../components/ds';
import { AddSheet } from './add-sheet';
import { jobPath, useDecisionScreen } from './shared';
import { useDecisionWords } from './words';

const isOn = (screen: DecisionScreen, job: JobId) => !!screen.slots.find((view) => view.slot === JOBS[job][0])?.live;

/** One check: its question, what it did today, and whether it runs. A tap opens its model, for the rare day someone wants to change it. */
function CheckRow({ job, screen }: { job: JobId; screen: DecisionScreen }) {
  const { w, locale } = useDecisionWords();
  const words = w.jobs[job];
  const slot = JOBS[job][0];
  const on = isOn(screen, job);
  const resting = screen.resting[job];
  const count = (value: number) => value.toLocaleString(locale);
  const unsure = screen.unsureToday[slot] ?? 0;
  const said = job === 'community' && screen.slots.find((view) => view.slot === slot)?.live?.fallback ? w.unsureSecond : w.unsure[job];
  const Icon = job === 'voice' ? Mic : ShieldCheck;
  const counts = `${w.today(count(screen.today[slot] ?? 0))} ${unsure ? said(unsure, count(unsure)) : w.noneUnsure}`;
  return (
    <li>
      <Link href={jobPath(job)} className="flex min-h-[72px] items-center gap-3.5 px-4 py-3.5 hover:bg-foreground/[.03]" data-testid={'decision-job-' + job}>
        <span className="grid size-11 shrink-0 place-items-center rounded-full bg-violet-500/15 text-violet-700 dark:text-violet-300" aria-hidden="true">
          <Icon size={20} />
        </span>
        <span className="grid min-w-0 flex-1 gap-0.5">
          <strong className="text-[15px] font-semibold">{words.question}</strong>
          <span className="text-sm text-muted-foreground">
            {resting ? `${resting.problem ? w.problems[resting.problem] : w.nothingToDo} ${counts}` : on ? counts : words.none}
          </span>
        </span>
        <span className={'shrink-0 rounded-full px-3 py-1 text-xs font-semibold ' + (resting ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300' : on ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-foreground/10 text-muted-foreground')}>
          {resting ? w.resting : on ? w.working : w.off}
        </span>
      </Link>
    </li>
  );
}

/** What Universe did about a check that got slow or wrong, told after the fact. */
function Fixed({ item }: { item: DecisionScreen['fixed'][number] }) {
  const { w, locale } = useDecisionWords();
  const [now] = useState(() => new Date());
  const from = new Date(item.from);
  const back = item.back ? new Date(item.back) : null;
  const time = (date: Date) => date.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
  const daysAgo = Math.round((new Date(now.toDateString()).getTime() - new Date((back ?? from).toDateString()).getTime()) / 86_400_000);
  const day = daysAgo <= 0 ? w.fixedToday : daysAgo === 1 ? w.fixedYesterday : w.fixedOn((back ?? from).toLocaleDateString(locale, { day: 'numeric', month: 'short' }));
  return (
    <section className="flex gap-3.5 rounded-2xl border border-border bg-card px-4 py-4" data-testid={'fixed-' + item.job}>
      <span className="grid size-11 shrink-0 place-items-center rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" aria-hidden="true">
        <RefreshCw size={20} />
      </span>
      <div className="grid min-w-0 gap-1">
        <h2 className="text-[15px] font-semibold">{back ? day : w.fixing}</h2>
        <p className="text-sm text-muted-foreground">{w.fixedText(item.job, item.why, time(from), back ? time(back) : null)}</p>
      </div>
    </section>
  );
}

/** Automatic checks: the small decisions Universe makes by itself. Nothing here needs doing once a decision model was added. */
export default function AutomaticChecksPage() {
  const isSuperAdmin = useIsSuperAdmin();
  const replacePage = useReplacePage();
  const { w, dir, lang } = useDecisionWords();
  const { screen, failed, reload } = useDecisionScreen(isSuperAdmin);
  const [adding, setAdding] = useState(false);
  // Each opening is a new sheet, so nothing typed before is still in it
  const [opening, setOpening] = useState(0);
  useEffect(() => {
    if (!isSuperAdmin) replacePage('/admin');
  }, [isSuperAdmin, replacePage]);
  if (!isSuperAdmin) return null;
  const none = !!screen && !JOB_IDS.some((job) => isOn(screen, job));
  return (
    <div className="grid min-w-0 gap-4" dir={dir} lang={lang}>
      <PageHeader title={w.title} context={w.subtitle} />
      {failed && !screen && <LoadError label={w.loadError} retry={reload} />}
      {!screen && !failed && <LoadingRows label={w.title} rows={2} />}
      {screen && (
        <>
          <ul className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card">
            {JOB_IDS.map((job) => <CheckRow key={job} job={job} screen={screen} />)}
          </ul>
          {none && (
            <section className="grid justify-items-start gap-2 rounded-2xl border border-border bg-card px-4 py-4">
              <h2 className="text-[15px] font-semibold">{w.oneStep}</h2>
              <p className="text-sm text-muted-foreground">{w.oneStepText}</p>
              <Button className="mt-2 h-11 px-5" onClick={() => { setOpening((value) => value + 1); setAdding(true); }}>
                <Plus size={16} aria-hidden="true" />
                {w.add}
              </Button>
            </section>
          )}
          {screen.fixed.map((item) => <Fixed key={item.job} item={item} />)}
          <AddSheet key={opening} open={adding} onClose={() => setAdding(false)} onChanged={reload} screen={screen} />
        </>
      )}
    </div>
  );
}
