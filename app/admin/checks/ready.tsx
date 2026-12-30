'use client';

import { useState } from 'react';
import Link from 'next/link';
import { ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { JOB_IDS } from '@/lib/decisions/jobs';
import type { SlotTest } from '@/lib/decisions/setup';
import { Spinner, callDecisions, jobPath, problemLine, scoreLine, testProblem } from './shared';
import { useDecisionWords } from './words';

/** After the test: how each job went, and one Use for all that passed. Nothing real is sent before it. */
export function Ready({ tests, onChanged, onDone }: { tests: SlotTest[]; onChanged: () => void; onDone: () => void }) {
  const { w } = useDecisionWords();
  const [used, setUsed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const revisions = tests.filter((test) => test.passed && test.revisionId).map((test) => ({ slot: test.slot, revisionId: test.revisionId }));

  async function use() {
    setBusy(true);
    setFailure(null);
    const answer = await callDecisions('/api/admin/decisions', { action: 'use', revisions });
    setBusy(false);
    onChanged();
    if (answer.ok) setUsed(true);
    else setFailure(problemLine(w, answer));
  }

  return (
    <div className="grid min-w-0 gap-3">
      <p className="text-sm text-muted-foreground">{w.rightOnTest}</p>
      {JOB_IDS.map((job) => {
        const mine = tests.filter((test) => test.job === job);
        if (!mine.length) return null;
        const passed = mine.some((test) => test.passed);
        const score = scoreLine(w, mine.map((test) => test.score));
        const stopped = mine.filter((test) => !test.passed);
        return (
          <section key={job} className="flex items-center gap-3 rounded-[14px] border border-border bg-card px-3.5 py-3" data-testid={'ready-' + job}>
            <div className="grid min-w-0 flex-1 gap-0.5">
              <strong className="text-[15px] font-semibold">{w.jobs[job].name}</strong>
              {score && <span className="text-sm text-muted-foreground"><bdi>{score}</bdi></span>}
              {stopped.map((test) => <span key={test.slot} className="text-sm text-destructive">{testProblem(w, test.problem)}</span>)}
            </div>
            {passed && used && <span className="shrink-0 text-sm font-medium text-emerald-600 dark:text-emerald-400">{w.nowInUse}</span>}
          </section>
        );
      })}
      {failure && <p role="alert" className="text-sm text-destructive">{failure}</p>}
      <Link href={jobPath('community')} className="flex min-h-14 items-center gap-3 rounded-[14px] border border-border bg-card px-3.5 py-2.5" onClick={onDone}>
        <span className="grid min-w-0 flex-1">
          <strong className="text-[15px] font-semibold">{w.more}</strong>
          <span className="text-xs text-muted-foreground">{w.moreHint}</span>
        </span>
        <ChevronRight size={18} className="shrink-0 text-muted-foreground rtl:-scale-x-100" aria-hidden="true" />
      </Link>
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" className="h-11 px-5" disabled={busy} onClick={onDone}>{used || !revisions.length ? w.done : w.cancel}</Button>
        {!used && revisions.length > 0 && (
          <Button className="h-11 px-5" disabled={busy} onClick={() => void use()}>
            <Spinner busy={busy} />
            {w.useShort}
          </Button>
        )}
      </div>
    </div>
  );
}
