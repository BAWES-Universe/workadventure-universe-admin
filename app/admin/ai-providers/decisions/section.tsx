'use client';

import { useState } from 'react';
import Link from 'next/link';
import { ChevronRight, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toast';
import { DECISION_SLOTS, type DecisionSlotId } from '@/lib/decisions/types';
import type { ConnectionView } from '@/lib/decisions/connections';
import type { SlotView } from '@/lib/decisions/config';
import { LoadError, LoadingRows, SectionHeader } from '../../components/ds';
import { AddSheet } from './add-sheet';
import { Confirm, Dot, callDecisions, companyName, modelOf, problemLine, useDecisionScreen } from './shared';
import { useDecisionWords } from './words';

/** The order the jobs are listed in: the one people meet first. */
const ORDER: DecisionSlotId[] = ['voice-check', 'discover-check', 'picture-check'].filter((slot): slot is DecisionSlotId => (DECISION_SLOTS as readonly string[]).includes(slot));

export const jobPath = (slot: DecisionSlotId) => `/admin/ai-providers/decisions/${slot}`;

function JobRow({ slot, view, connections, today }: { slot: DecisionSlotId; view: SlotView; connections: ConnectionView[]; today: number }) {
  const { w, locale } = useDecisionWords();
  const job = w.jobs[slot];
  return (
    <Link href={jobPath(slot)} className="flex min-h-16 items-center gap-3 rounded-[14px] border border-border bg-card px-3.5 py-3 hover:border-foreground/25" data-testid={'decision-job-' + slot}>
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className="text-xs font-semibold text-muted-foreground">{job.name}</span>
        <strong className="text-[15px] font-semibold">{job.question}</strong>
        {view.live && (
          <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <Dot tone="on" />
            <bdi>{modelOf(connections, view.live).name}</bdi>
            <span>· <bdi>{today.toLocaleString(locale)}</bdi> {slot === 'voice-check' ? w.linesToday : w.checkedToday}</span>
          </span>
        )}
        {view.candidate && (
          <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <Dot tone="trying" />
            {w.trying} <bdi>{modelOf(connections, view.candidate).name}</bdi>
          </span>
        )}
        {!view.live && !view.candidate && <span className="text-xs text-muted-foreground">{job.none}</span>}
      </span>
      <span className="shrink-0 rounded-full border border-border px-4 py-2 text-sm font-medium">{view.live || view.candidate ? w.change : w.choose}</span>
    </Link>
  );
}

/** The one "Decision models" section of the Universe AI page: the three jobs, what is connected, and Add. */
export function DecisionsSection() {
  const { w, dir, lang } = useDecisionWords();
  const { screen, failed, reload } = useDecisionScreen();
  const { addToast } = useToast();
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<ConnectionView | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  async function remove() {
    if (!removing) return;
    setBusy(true);
    setFailure(null);
    const answer = await callDecisions('/api/admin/decisions/connections', { action: 'remove', id: removing.id });
    setBusy(false);
    if (!answer.ok) {
      setFailure(problemLine(w, answer));
      return;
    }
    addToast({ description: w.saved, variant: 'success', duration: 2500 });
    setRemoving(null);
    reload();
  }

  return (
    <section className="grid min-w-0 gap-2" dir={dir} lang={lang} aria-labelledby="decision-models">
      <SectionHeader id="decision-models" title={w.title} />
      <p className="text-sm text-muted-foreground">{w.subtitle}</p>
      {failed && <LoadError label={w.loadError} retry={reload} />}
      {!screen && !failed && <LoadingRows label={w.title} rows={3} />}
      {screen && (
        <>
          {ORDER.map((slot) => {
            const view = screen.slots.find((item) => item.slot === slot);
            return view && <JobRow key={slot} slot={slot} view={view} connections={screen.connections} today={screen.today[slot] ?? 0} />;
          })}
          <h3 className="mt-2 text-xs font-semibold uppercase text-muted-foreground">{w.connected}</h3>
          {screen.connections.length === 0 && <p className="text-sm text-muted-foreground">{w.noneConnected}</p>}
          {screen.connections.map((connection) => (
            <button
              key={connection.id}
              type="button"
              className="flex min-h-14 w-full items-center gap-3 rounded-[14px] border border-border bg-card px-3.5 py-2.5 text-start hover:border-foreground/25"
              onClick={() => { setFailure(null); setRemoving(connection); }}
            >
              <span aria-hidden="true" className="grid h-9 w-9 shrink-0 place-content-center rounded-xl bg-foreground/[.07] text-sm font-bold">{companyName(w, connection.company).slice(0, 1)}</span>
              <span className="grid min-w-0 flex-1">
                <strong className="text-[15px] font-semibold"><bdi>{companyName(w, connection.company)}</bdi></strong>
                <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  <bdi>{connection.name}</bdi> · {w.key} <bdi>••••{connection.keyLast4}</bdi>
                </span>
              </span>
              <ChevronRight size={18} className="shrink-0 text-muted-foreground rtl:-scale-x-100" aria-hidden="true" />
            </button>
          ))}
          <Button variant="outline" className="h-11 justify-self-start px-5" onClick={() => setAdding(true)}>
            <Plus size={16} aria-hidden="true" />
            {w.add}
          </Button>
          <AddSheet open={adding} onClose={() => setAdding(false)} onAdded={reload} termsChecked={screen.termsChecked} />
        </>
      )}
      <Confirm
        open={!!removing}
        title={w.removeTitle(removing?.name ?? '')}
        text={w.removeText}
        go={w.remove}
        cancel={w.cancel}
        busy={busy}
        failure={failure}
        onClose={() => setRemoving(null)}
        onGo={() => void remove()}
        dir={dir}
        lang={lang}
      />
    </section>
  );
}
