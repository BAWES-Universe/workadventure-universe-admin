'use client';

import { useState } from 'react';
import Link from 'next/link';
import { ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { JOB_IDS, type JobId } from '@/lib/decisions/jobs';
import type { DecisionScreen } from '@/lib/decisions/screen';
import type { SlotTest } from '@/lib/decisions/setup';
import { MonthAmount, Spinner, callDecisions, jobPath, problemLine, scoreLine, testProblem } from './shared';
import { useDecisionWords } from './words';

/** After the test: how each job went, Use for the ones that passed, and the one monthly amount. Nothing real is sent before Use. */
export function Ready({ tests, month, onChanged, onAddAnother, onDone }: {
  tests: SlotTest[]; month: DecisionScreen['month']; onChanged: () => void; onAddAnother: () => void; onDone: () => void;
}) {
  const { w, locale } = useDecisionWords();
  const [used, setUsed] = useState<JobId[]>([]);
  const [busy, setBusy] = useState<JobId | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  async function use(job: JobId) {
    setBusy(job);
    setFailure(null);
    const revisions = tests.filter((test) => test.job === job && test.passed && test.revisionId).map((test) => ({ slot: test.slot, revisionId: test.revisionId }));
    const answer = await callDecisions('/api/admin/decisions', { action: 'use', revisions });
    setBusy(null);
    onChanged();
    if (answer.ok) setUsed((jobs) => [...jobs, job]);
    else setFailure(problemLine(w, answer, locale));
  }

  return (
    <div className="grid min-w-0 gap-3">
      <p className="text-sm text-muted-foreground">{w.rightOnTest}</p>
      {JOB_IDS.map((job) => {
        const mine = tests.filter((test) => test.job === job);
        if (!mine.length) return null;
        const passed = mine.some((test) => test.passed);
        const score = scoreLine(w, mine.map((test) => test.score));
        const noPictures = mine.some((test) => test.slot === 'picture-check' && test.problem === 'no_image_support');
        const stopped = mine.filter((test) => !test.passed && !(test.slot === 'picture-check' && test.problem === 'no_image_support'));
        return (
          <section key={job} className="flex items-center gap-3 rounded-[14px] border border-border bg-card px-3.5 py-3" data-testid={'ready-' + job}>
            <div className="grid min-w-0 flex-1 gap-0.5">
              <strong className="text-[15px] font-semibold">{w.jobs[job].name}</strong>
              {score && <span className="text-sm text-muted-foreground"><bdi>{score}</bdi></span>}
              {stopped.map((test) => <span key={test.slot} className="text-sm text-destructive">{testProblem(w, test.problem)}</span>)}
              {noPictures && (
                <>
                  <span className="text-sm text-muted-foreground">{w.picturesWait}</span>
                  <button type="button" className="min-h-11 justify-self-start text-sm font-medium underline underline-offset-2" onClick={onAddAnother}>{w.addAnother}</button>
                </>
              )}
            </div>
            {passed && (used.includes(job)
              ? <span className="shrink-0 text-sm font-medium text-emerald-600 dark:text-emerald-400">{w.nowInUse}</span>
              : (
                <Button className="h-11 shrink-0 px-5" disabled={busy !== null} onClick={() => void use(job)}>
                  <Spinner busy={busy === job} />
                  {w.useShort}
                </Button>
              ))}
          </section>
        );
      })}
      {failure && <p role="alert" className="text-sm text-destructive">{failure}</p>}
      <MonthAmount month={month} onSaved={onChanged} />
      <Link href={jobPath('community')} className="flex min-h-14 items-center gap-3 rounded-[14px] border border-border bg-card px-3.5 py-2.5" onClick={onDone}>
        <span className="grid min-w-0 flex-1">
          <strong className="text-[15px] font-semibold">{w.more}</strong>
          <span className="text-xs text-muted-foreground">{w.moreHint}</span>
        </span>
        <ChevronRight size={18} className="shrink-0 text-muted-foreground rtl:-scale-x-100" aria-hidden="true" />
      </Link>
      <Button variant="outline" className="h-11 justify-self-end px-5" onClick={onDone}>{w.done}</Button>
    </div>
  );
}
