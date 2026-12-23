'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Globe, Mic, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { JOBS, JOB_IDS, type JobId } from '@/lib/decisions/jobs';
import type { DecisionScreen } from '@/lib/decisions/screen';
import { LoadError, LoadingRows, SectionHeader } from '../../components/ds';
import { AddSheet } from './add-sheet';
import { OpenerDown } from './opener';
import { Dot, jobPath, modelOf, useDecisionScreen } from './shared';
import { useDecisionWords } from './words';

function JobRow({ job, screen }: { job: JobId; screen: DecisionScreen }) {
  const { w, locale } = useDecisionWords();
  const words = w.jobs[job];
  const [main, pictures] = JOBS[job].map((slot) => screen.slots.find((view) => view.slot === slot));
  const live = main?.live ?? null;
  const candidate = main?.candidate ?? null;
  const Icon = job === 'voice' ? Mic : Globe;
  return (
    <Link href={jobPath(job)} className="flex min-h-16 items-center gap-3 rounded-[14px] border border-border bg-card px-3.5 py-3 hover:border-foreground/25" data-testid={'decision-job-' + job}>
      <Icon size={20} className="shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className="text-xs font-semibold text-muted-foreground">{words.name}</span>
        <strong className="text-[15px] font-semibold">{words.question}</strong>
        {live && (
          <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <Dot tone="on" />
            <bdi>{modelOf(screen.connections, live).name}</bdi>
            <span>· <bdi>{(screen.today[JOBS[job][0]] ?? 0).toLocaleString(locale)}</bdi> {job === 'voice' ? w.linesToday : w.pagesToday}</span>
          </span>
        )}
        {candidate && (
          <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <Dot tone="trying" />
            {w.trying} <bdi>{modelOf(screen.connections, candidate).name}</bdi>
          </span>
        )}
        {!live && !candidate && <span className="text-xs text-muted-foreground">{words.none}</span>}
        {live && screen.month.limitMicros === null && <span className="text-xs text-amber-600 dark:text-amber-400">{w.needMonth}</span>}
        {job === 'community' && live && !pictures?.live && <span className="text-xs text-muted-foreground">{w.picturesWait}</span>}
        {job === 'community' && live && <span className="text-xs text-muted-foreground">{pictures?.live ? w.outsideWait : w.scriptsWait}</span>}
        {job === 'community' && live && pictures?.live && <OpenerDown />}
      </span>
      <span className="shrink-0 rounded-full border border-border px-4 py-2 text-sm font-medium">{live || candidate ? w.change : w.choose}</span>
    </Link>
  );
}

/** The one "Decision models" section of the Universe AI page: the two jobs, and Add. */
export function DecisionsSection() {
  const { w, dir, lang } = useDecisionWords();
  const { screen, failed, reload } = useDecisionScreen();
  const [adding, setAdding] = useState(false);
  // Each opening is a new sheet, so nothing typed before is still in it
  const [opening, setOpening] = useState(0);
  return (
    <section className="grid min-w-0 gap-2" dir={dir} lang={lang} aria-labelledby="decision-models">
      <SectionHeader id="decision-models" title={w.title} />
      <p className="text-sm text-muted-foreground">{w.subtitle}</p>
      {failed && <LoadError label={w.loadError} retry={reload} />}
      {!screen && !failed && <LoadingRows label={w.title} rows={2} />}
      {screen && (
        <>
          {JOB_IDS.map((job) => <JobRow key={job} job={job} screen={screen} />)}
          <Button className="h-11 justify-self-start px-5" onClick={() => { setOpening((value) => value + 1); setAdding(true); }}>
            <Plus size={16} aria-hidden="true" />
            {w.add}
          </Button>
          <AddSheet key={opening} open={adding} onClose={() => setAdding(false)} onChanged={reload} screen={screen} />
        </>
      )}
    </section>
  );
}
