'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Info } from 'lucide-react';
import { LoadError, LoadingRows } from './ds';
import type { ComputerMoney } from '@/lib/computer-money';

/**
 * "Computers and money", read only (design v5.1, stage 1). It shows; it saves nothing, reserves nothing and starts nothing. Where the
 * server answers that there is nothing for this person (403 or 404), this renders nothing.
 */

export const money = (micros: number): string => `$${(micros / 1_000_000).toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const when = (iso: string): string => new Date(iso).toLocaleString('en', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
const day = (iso: string): string => new Date(iso).toLocaleDateString('en', { day: 'numeric', month: 'short', year: 'numeric' });
const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString('en')} ${n === 1 ? one : many}`;

interface Segment {
  id: string;
  label: string;
  micros: number;
  tone: string;
  note: string;
}

/** The bar's parts, in the order the design names them. Available last; a month already over its budget shows the shortfall as its own segment. */
export function segmentsOf(view: ComputerMoney): Segment[] {
  const b = view.budget;
  const parts: Segment[] = [
    { id: 'spent', label: 'Spent', micros: b.spentMicros, tone: 'bg-slate-600', note: (b.paidByCreditMicros ?? 0) > 0 ? 'Recorded this month, without what credit paid' : 'Every cost recorded this month' },
    { id: 'held', label: 'Held for active work', micros: b.heldMicros, tone: 'bg-sky-500', note: 'Room held for steps that have not happened yet' },
    { id: 'awaiting', label: 'Awaiting settlement', micros: b.awaitingMicros, tone: 'bg-amber-500', note: 'Holds that ran out and paused time not yet booked: no final figure yet' },
    { id: 'disks', label: 'Kept disks', micros: b.disksMicros, tone: 'bg-violet-500', note: 'What the disks we keep cost for a month' },
    { id: 'reserve', label: 'Safety reserve', micros: b.reserveMicros, tone: 'bg-zinc-400', note: 'Kept back, never given to new work' },
  ];
  // Without a budget there is nothing to be available under or over: the parts stand alone and the card says it is not set
  if (b.budgetMicros === null) return parts;
  parts.push(
    b.shortfallMicros > 0
      ? { id: 'over', label: 'Over the budget', micros: b.shortfallMicros, tone: 'bg-red-500', note: 'Beyond the line where the budget ends' }
      : { id: 'available', label: 'Available under this month’s budget', micros: b.availableMicros, tone: 'bg-emerald-500', note: 'What new work can still use' },
  );
  return parts;
}

/**
 * The bar is the month's budget. The parts that are counted (everything but a shortfall) share it; a month already over its budget is shown with the bar as wide as what is
 * counted and a marker where the budget ends, so the proportions stay true and the shortfall is the part beyond the marker, never an extra slice.
 */
function Bar({ segments, budgetMicros }: { segments: Segment[]; budgetMicros: number | null }) {
  const counted = segments.filter((part) => part.id !== 'over');
  const whole = counted.reduce((sum, part) => sum + part.micros, 0);
  const marker = budgetMicros !== null && segments.some((part) => part.id === 'over') && whole > 0 ? (budgetMicros / whole) * 100 : null;
  return (
    <div className="relative" aria-hidden="true">
      <div className="flex h-5 w-full overflow-hidden rounded-full border border-border" data-testid="money-bar">
        {whole > 0 ? (
          counted
            .filter((part) => part.micros > 0)
            .map((part) => <span key={part.id} className={part.tone} style={{ width: `${(part.micros / whole) * 100}%` }} title={`${part.label}: ${money(part.micros)}`} />)
        ) : (
          <span className="w-full bg-muted" />
        )}
      </div>
      {marker !== null && <span className="absolute -top-1 bottom-[-4px] w-0.5 rounded bg-red-500" style={{ left: `${marker}%` }} data-testid="money-budget-marker" title="The budget ends here" />}
    </div>
  );
}

function Line({ icon, tone, title, children, testId }: { icon: 'bad' | 'good' | 'unknown'; tone?: string; title: string; children?: React.ReactNode; testId: string }) {
  const Icon = icon === 'bad' ? AlertTriangle : icon === 'good' ? CheckCircle2 : Info;
  const colour = icon === 'bad' ? 'text-red-600 dark:text-red-400' : icon === 'good' ? 'text-emerald-600 dark:text-emerald-400' : 'text-muted-foreground';
  return (
    <div className={`flex items-start gap-3 rounded-[14px] border border-border bg-card px-3.5 py-3 ${tone ?? ''}`} data-testid={testId}>
      <Icon size={18} aria-hidden="true" className={`mt-0.5 shrink-0 ${colour}`} />
      <div className="grid min-w-0 gap-0.5">
        <strong className="text-sm font-semibold">{title}</strong>
        {children && <span className="text-xs leading-snug text-muted-foreground">{children}</span>}
      </div>
    </div>
  );
}

function Value({ label, value, hint, testId }: { label: string; value: React.ReactNode; hint?: React.ReactNode; testId: string }) {
  return (
    <div className="flex min-h-14 items-center justify-between gap-4 rounded-[14px] border border-border bg-card px-3.5 py-3" data-testid={testId}>
      <span className="grid min-w-0 gap-0.5">
        <strong className="text-sm font-semibold">{label}</strong>
        {hint && <span className="text-xs leading-snug text-muted-foreground">{hint}</span>}
      </span>
      <span className="shrink-0 text-right text-sm font-bold">{value}</span>
    </div>
  );
}

const isView = (body: unknown): body is ComputerMoney => {
  if (typeof body !== 'object' || body === null) return false;
  const view = body as Partial<ComputerMoney>;
  return typeof view.checkedAt === 'string' && !!view.budget && !!view.work && !!view.jobs && !!view.settings && !!view.crossCheck && !!view.month;
};

/** `saves` changes when a limit is saved on the page, so what is shown here is read again. */
export function ComputersAndMoney({ saves = 0 }: { saves?: number } = {}) {
  const [view, setView] = useState<ComputerMoney | null>(null);
  const [state, setState] = useState<'loading' | 'off' | 'failed' | 'ready'>('loading');

  // Only the newest read is shown: one that began before a save may answer after the one that followed it
  const reads = useRef(0);

  const load = useCallback(async () => {
    const read = ++reads.current;
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch('/api/admin/computer-money', { cache: 'no-store' });
      if (read !== reads.current) return;
      // Nothing for this person: nothing is shown and nothing about the page changes
      if (response.status === 404 || response.status === 403) return setState('off');
      if (!response.ok) throw new Error('load');
      const body: unknown = await response.json();
      if (read !== reads.current) return;
      // An answer that is not this view's shape (another service answering the address) is not shown: the page stays as it was
      if (!isView(body)) return setState('off');
      setView(body);
      setState('ready');
    } catch {
      if (read === reads.current) setState('failed');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, saves]);

  if (state === 'off') return null;
  if (state === 'loading') return <LoadingRows label="computers and money" rows={3} />;
  if (state === 'failed' || !view) {
    return (
      <LoadError
        label="computers and money"
        retry={() => {
          setState('loading');
          void load();
        }}
      />
    );
  }

  const { budget, work, jobs, settings } = view;
  const segments = segmentsOf(view);
  const blocked = work.state !== 'open';
  const waitingTotal = jobs.waitingForSlot + jobs.waitingForBudget + jobs.waitingForAllowance;
  const setAside = segments.filter((part) => ['held', 'awaiting', 'disks', 'reserve'].includes(part.id));
  const available = budget.budgetMicros === null ? null : segments[segments.length - 1];

  return (
    <section className="grid min-w-0 gap-3" aria-labelledby="computers-money" data-testid="computers-money">
      <div className="grid gap-1">
        <h3 id="computers-money" className="text-base font-semibold">
          Computers and money
        </h3>
        <p className="text-xs leading-snug text-muted-foreground">
          Read only. Nothing on this part saves, spends or starts anything. Checked {when(view.checkedAt)}.
        </p>
      </div>

      {/* Two honest lines: the problem first, never a green banner on top of a red one */}
      {blocked ? (
        <>
          <Line icon="bad" title={work.headline} testId="money-work">
            {work.detail}
          </Line>
          <Line icon="unknown" title="Funding: not read here yet" testId="money-funding">
            {view.funding.note}
          </Line>
        </>
      ) : (
        <>
          <Line icon="unknown" title="Funding: not read here yet" testId="money-funding">
            {view.funding.note}
          </Line>
          <Line icon="good" title={work.headline} testId="money-work">
            {work.detail}
          </Line>
        </>
      )}

      <div className="grid gap-3 rounded-[14px] border border-border bg-card px-3.5 py-3" data-testid="money-budget">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <strong className="text-sm font-semibold">This month’s budget</strong>
          <span className="text-sm font-bold" data-testid="money-budget-amount">
            {budget.budgetMicros === null ? 'Not set' : money(budget.budgetMicros)}
          </span>
        </div>
        <Bar segments={segments} budgetMicros={budget.budgetMicros} />
        {/* Desktop: every part, labelled, with its amount */}
        <ul className="hidden gap-1.5 sm:grid" data-testid="money-parts">
          {segments.map((part) => (
            <li key={part.id} className="flex items-center justify-between gap-3 text-xs">
              <span className="flex min-w-0 items-center gap-2">
                <span className={`size-2.5 shrink-0 rounded-full ${part.tone}`} aria-hidden="true" />
                <span className="font-medium">{part.label}</span>
                <span className="hidden text-muted-foreground lg:inline">{part.note}</span>
              </span>
              <span className="shrink-0 font-semibold tabular-nums">{money(part.micros)}</span>
            </li>
          ))}
        </ul>
        {/* Phone: Spent, Set aside (all four together), Available; the four amounts one tap away */}
        <div className="grid gap-1.5 sm:hidden" data-testid="money-parts-phone">
          <div className="flex justify-between text-xs">
            <span className="font-medium">Spent</span>
            <span className="font-semibold tabular-nums">{money(budget.spentMicros)}</span>
          </div>
          <details>
            <summary className="flex cursor-pointer list-none justify-between text-xs">
              <span className="font-medium">Set aside (tap for the four parts)</span>
              <span className="font-semibold tabular-nums">{money(budget.setAsideMicros)}</span>
            </summary>
            <ul className="mt-1.5 grid gap-1 pl-3">
              {setAside.map((part) => (
                <li key={part.id} className="flex justify-between text-xs text-muted-foreground">
                  <span>{part.label}</span>
                  <span className="tabular-nums">{money(part.micros)}</span>
                </li>
              ))}
            </ul>
          </details>
          <div className="flex justify-between text-xs">
            <span className="font-medium">{available === null ? 'Budget' : budget.shortfallMicros > 0 ? 'Over the budget' : 'Available'}</span>
            <span className="font-semibold tabular-nums">{available === null ? 'Not set' : money(available.micros)}</span>
          </div>
        </div>
        {(budget.paidByCreditMicros ?? 0) > 0 && (
          <div className="flex justify-between gap-3 border-t border-border pt-2 text-xs" data-testid="money-paid-by-credit">
            <span className="min-w-0">
              <span className="font-medium">Paid by people’s credit</span> <span className="text-muted-foreground">Not counted in the budget</span>
            </span>
            <span className="shrink-0 font-semibold tabular-nums">{money(budget.paidByCreditMicros)}</span>
          </div>
        )}
        <p className="text-xs leading-snug text-muted-foreground">
          Budget resets {when(view.month.resetsAt)} your time (the month runs on UTC). An amount here never promises a free slot or a machine; the jobs below show the real blockers.
        </p>
        {budget.availableMicros > 0 && work.state === 'budget_too_small' && <p className="text-xs font-medium text-amber-700 dark:text-amber-400">A small amount is left, but not enough for the next step.</p>}
      </div>

      <div className="grid gap-2 rounded-[14px] border border-border bg-card px-3.5 py-3" data-testid="money-jobs">
        <strong className="text-sm font-semibold">Jobs, counted once each</strong>
        <ul className="grid gap-1.5 text-xs">
          <li className="flex justify-between gap-3">
            <span>
              Running now <span className="text-muted-foreground">of {jobs.slotsAll === null ? '—' : jobs.slotsAll} slots for everyone</span>
            </span>
            <span className="font-semibold tabular-nums">{jobs.running}</span>
          </li>
          <li className="flex justify-between gap-3">
            <span>
              Holding a computer for its person <span className="text-muted-foreground">(takes a slot like a running job)</span>
            </span>
            <span className="font-semibold tabular-nums" data-testid="jobs-with-person">
              {jobs.withPerson ?? 0}
            </span>
          </li>
          <li className="flex justify-between gap-3">
            <span>
              Waiting for more monthly budget <span className="text-muted-foreground">(starts in its turn when room appears)</span>
            </span>
            <span className="font-semibold tabular-nums" data-testid="jobs-waiting-budget">
              {jobs.waitingForBudget}
            </span>
          </li>
          <li className="flex justify-between gap-3">
            <span>
              Waiting for a free slot or its Brick’s turn <span className="text-muted-foreground">(starts in turn)</span>
            </span>
            <span className="font-semibold tabular-nums">{jobs.waitingForSlot}</span>
          </li>
          <li className="flex justify-between gap-3">
            <span>
              Waiting for the member’s own allowance <span className="text-muted-foreground">(they can ask for more)</span>
            </span>
            <span className="font-semibold tabular-nums">{jobs.waitingForAllowance}</span>
          </li>
          <li className="flex justify-between gap-3">
            <span>
              Paused because the member’s month or a limit ran out <span className="text-muted-foreground">(carries on by itself when more arrives, only if nothing changed)</span>
            </span>
            <span className="font-semibold tabular-nums">{jobs.pausedByMonthOrRule}</span>
          </li>
          <li className="flex justify-between gap-3">
            <span>
              Paused by the member <span className="text-muted-foreground">(only Resume continues it)</span>
            </span>
            <span className="font-semibold tabular-nums">{jobs.pausedByMember}</span>
          </li>
          <li className="flex justify-between gap-3">
            <span>
              Stopped in the last 7 days by a limit <span className="text-muted-foreground">(stay stopped; the member presses Try again)</span>
            </span>
            <span className="font-semibold tabular-nums" data-testid="jobs-stopped">
              {jobs.stoppedRecentlyByBudget + jobs.stoppedRecentlyByAllowance + jobs.stoppedRecentlyByRule}
            </span>
          </li>
        </ul>
        {waitingTotal === 0 && jobs.pausedByMonthOrRule === 0 && jobs.stoppedRecentlyByBudget === 0 && <p className="text-xs text-muted-foreground">No job is waiting on the monthly budget now.</p>}
      </div>

      <Value
        label="Member computer allowance, a month"
        testId="money-allowance"
        value={settings.allowanceMicros === null ? 'Not set' : money(settings.allowanceMicros)}
        hint={
          <>
            In force now{settings.allowanceSetAt ? `, set by ${settings.allowanceSetBy ?? 'an admin'} on ${day(settings.allowanceSetAt)}` : ''}.{' '}
            {settings.scheduled ? `Already scheduled: ${money(settings.scheduled.micros)} from ${day(settings.scheduled.from)}.` : 'Nothing is scheduled.'} Change it in the Bricks group below, as before.
          </>
        }
      />
      <Value
        label="Monthly computer budget"
        testId="money-budget-setting"
        value={settings.budgetMicros === null ? 'Not set' : money(settings.budgetMicros)}
        hint="In force now. Change it under “Computers, shared limits” below."
      />
      <Value
        label="Jobs running at once"
        testId="money-slots"
        value={`${settings.atOnceMember ?? '—'} per member · ${settings.atOnceAll ?? '—'} everyone`}
        hint="Change them under “Computers, shared limits” below."
      />
      <Value label="Safety reserve and disk price" testId="money-reserve" value={`${settings.reserveMicros === null ? '—' : money(settings.reserveMicros)} reserve`} hint={settings.storageMicrosPerGbMonth === null ? 'Disk price not set.' : `Kept disks cost ${money(settings.storageMicrosPerGbMonth)} per GB a month.`} />

      {view.unpricedCalls > 0 && (
        <Line icon="unknown" title={`${plural(view.unpricedCalls, 'computer event')} with no price yet this month`} testId="money-unpriced">
          Today these count as $0 in the totals above and in the member’s allowance; the room held for them was closed when they ended. A separate, tested correction handles them; nothing about it is switched on here.
        </Line>
      )}

      <details className="rounded-[14px] border border-border bg-card px-3.5 py-3" data-testid="money-check" open={!view.crossCheck.ok}>
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 text-sm font-semibold">
          <span>Checked against a second count of the same records</span>
          <span className={`shrink-0 whitespace-nowrap ${view.crossCheck.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`} data-testid="money-check-result">
            {view.crossCheck.ok ? 'All match' : 'Differences found'}
          </span>
        </summary>
        <table className="mt-2 w-full text-xs">
          <thead>
            <tr className="text-left text-muted-foreground">
              <th className="py-1 pr-2 font-medium">What</th>
              <th className="py-1 pr-2 font-medium">Admission rule</th>
              <th className="py-1 pr-2 font-medium">Recount</th>
              <th className="py-1 font-medium">Same</th>
            </tr>
          </thead>
          <tbody>
            {view.crossCheck.rows.map((row) => (
              <tr key={row.label} className="border-t border-border align-top">
                <td className="py-1 pr-2">{row.label}</td>
                <td className="py-1 pr-2 tabular-nums">{row.rule}</td>
                <td className="py-1 pr-2 tabular-nums">{row.recount}</td>
                <td className="py-1 font-semibold">{row.same ? 'Yes' : row.info ? 'Differs (info)' : 'No'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </section>
  );
}
