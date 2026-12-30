'use client';

import { useEffect, useRef, useState } from 'react';
import { LoadError, LoadingRows } from './ds';
import { LimitGroup, type Limit } from './limits';
import type { AppUsePerson, AppUseReport } from '@/lib/app-use-report';

/**
 * The limits kept in the meter's settings that had no place to see or change them: the two monthly limits on connected Apps (with what
 * has been used and who has run out), the shared computer limits and the speech limits. None has a built-in value here: each shows what
 * is saved, or "Not set".
 */

export type MeterSettings = Record<string, number | null>;
type Settings = MeterSettings;

const dollars = (micros: number) => `$${(micros / 1_000_000).toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });

/** How a saved number is shown and typed: money in dollars (kept in millionths), speech in minutes (kept in seconds), the rest as is. */
const SCALES: Record<string, number> = {
  appUseCeilingMicros: 1_000_000,
  appUseMemberCeilingMicros: 1_000_000,
  appUseMicros: 1_000_000,
  poolCeilingMicros: 1_000_000,
  reserveMicros: 1_000_000,
  storageMicrosPerGbMonth: 1_000_000,
  speechCeilingSeconds: 60,
  speechMemberCeilingSeconds: 60,
};
const scaleOf = (id: string) => SCALES[id] ?? 1;

function row(settings: Settings, id: string, words: Pick<Limit, 'label' | 'hint' | 'unit'> & Partial<Limit>, range: { min: number; max: number; whole?: boolean }): Limit {
  const saved = settings[id] ?? null;
  return { id, value: saved === null ? 0 : saved / scaleOf(id), recommended: -1, unset: saved === null, options: [], range, ...words };
}

export function appLimitRows(settings: Settings, report: AppUseReport | null): Limit[] {
  const everyone = report?.everyone;
  const back = report ? day(report.month.end) : null;
  // Only those at their own limit now: one turned away by everyone's limit, or before a limit was raised, has not run out of theirs
  const out = report?.people.filter((person) => person.atLimit).length ?? 0;
  const everyoneStatus =
    !everyone || !back
      ? undefined
      : everyone.limitMicros === null
        ? `Not set, so Apps connected by sign-in are stopped for everyone. ${dollars(everyone.usedMicros)} used this month.`
        : everyone.atLimit
          ? `Reached: ${dollars(everyone.usedMicros)} of ${dollars(everyone.limitMicros)} used. Apps connected by sign-in are stopped for everyone until ${back}, or until you raise this.`
          : `${dollars(everyone.usedMicros)} of ${dollars(everyone.limitMicros)} used this month, ${dollars(everyone.limitMicros - everyone.usedMicros)} left.`;
  return [
    row(settings, 'appUseCeilingMicros', { label: 'Apps: monthly limit for everyone together', hint: 'The most Universe pays in a month for steps in Apps connected by sign-in. 0 pauses them.', unit: 'dollars', status: everyoneStatus, note: 'Applies from the next step an App takes.' }, { min: 0, max: 1_000_000_000 }),
    row(
      settings,
      'appUseMemberCeilingMicros',
      {
        label: 'Apps: monthly limit for each person',
        hint: 'One person’s share, all their Bricks added together. Apps connected with their own key are never counted.',
        unit: 'dollars',
        status: report ? (out === 0 ? 'Nobody has run out this month.' : `${out === 1 ? '1 person has' : `${out} people have`} run out this month. See below.`) : undefined,
        note: 'Applies from the next step an App takes.',
      },
      { min: 0, max: 1_000_000 },
    ),
    row(
      settings,
      'appUseMicros',
      { label: 'Apps: one price for every step', hint: 'Counts every paid App step at this price instead of the provider’s price list. To stop Apps, set a limit to 0.', unit: 'dollars', clearable: { label: 'Use the price list', meaning: 'Each step counts at the provider’s own price.' } },
      { min: 0.000001, max: 1_000 },
    ),
  ];
}

export function computerSharedRows(settings: Settings): Limit[] {
  return [
    row(settings, 'poolCeilingMicros', { label: 'Computers: monthly budget for everyone', hint: 'The most free computer use may cost in a month. Work paid by credit goes on past it.', unit: 'dollars' }, { min: 0.01, max: 1_000_000_000 }),
    row(settings, 'reserveMicros', { label: 'Computers: safety reserve', hint: 'Kept back from the budget, never given to new work.', unit: 'dollars' }, { min: 0, max: 1_000_000_000 }),
    row(settings, 'storageMicrosPerGbMonth', { label: 'Computers: price of a kept disk', hint: 'What one GB kept for a month costs.', unit: 'dollars' }, { min: 0, max: 1_000_000 }),
    row(settings, 'atOnceMember', { label: 'Computers: jobs at once for each person', hint: 'More than this wait in line.', unit: 'jobs' }, { min: 1, max: 100_000, whole: true }),
    row(settings, 'atOnceAll', { label: 'Computers: jobs at once for everyone', hint: 'More than this wait in line.', unit: 'jobs' }, { min: 1, max: 1_000_000, whole: true }),
    row(settings, 'renewMinutes', { label: 'Computers: minutes a job’s room is held', hint: 'A running job renews before this ends.', unit: 'minutes' }, { min: 1, max: 1_440, whole: true }),
  ];
}

export function speechStatus(report: AppUseReport | null): string | undefined {
  const speech = report?.speech;
  if (!speech) return undefined;
  const used = `${Math.round(speech.usedSeconds / 60).toLocaleString('en')} minutes used this month.`;
  if (!speech.stoppedTimes || !speech.lastStoppedAt) return used;
  return `${used} Turned away ${speech.stoppedTimes === 1 ? 'once' : `${speech.stoppedTimes.toLocaleString('en')} times`}, last on ${day(speech.lastStoppedAt)}.`;
}

export function speechRows(settings: Settings, report: AppUseReport | null = null): Limit[] {
  const empty = { label: 'Leave it empty', meaning: 'Universe AI pays for no speech until a number is set.' };
  return [
    row(settings, 'speechCeilingSeconds', { label: 'Speech: minutes a month for everyone', status: speechStatus(report), hint: 'Audio heard and voice spoken on Universe AI, in calls and voice notes. 0 pauses it.', unit: 'minutes', clearable: empty }, { min: 0, max: 16_000_000, whole: true }),
    row(settings, 'speechMemberCeilingSeconds', { label: 'Speech: minutes a month for each person', hint: 'One person’s share of the line above.', unit: 'minutes', clearable: empty }, { min: 0, max: 1_600_000, whole: true }),
  ];
}

const REASONS: Record<string, string> = { person: 'their own limit', month: 'everyone’s limit', not_set: 'a limit was not set' };

export function stoppedLine(person: AppUsePerson): string | null {
  if (person.stopped.length === 0) return person.atLimit ? 'Has reached their own limit.' : null;
  return person.stopped.map((stop) => `Stopped ${stop.times === 1 ? 'once' : `${stop.times.toLocaleString('en')} times`} by ${REASONS[stop.reason] ?? stop.reason}, last on ${day(stop.lastAt)}.`).join(' ');
}

function People({ report }: { report: AppUseReport }) {
  return (
    <section className="grid gap-2" aria-label="Who used Apps this month" data-testid="app-use-people">
      <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Who used Apps this month</h3>
      {report.people.length === 0 && <p className="text-sm text-muted-foreground">Nobody has used an App that Universe pays for this month.</p>}
      {report.people.map((person) => {
        const line = stoppedLine(person);
        // Their own limit, extra included: the bar and the figure beside it are what the limit itself counts
        const share = person.limitMicros ? Math.min(100, (person.usedMicros / person.limitMicros) * 100) : person.atLimit ? 100 : 0;
        return (
          <div key={person.id} className="grid gap-1.5 rounded-[14px] border border-border bg-card px-3.5 py-3" data-testid="app-use-person">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3">
              <strong className="min-w-0 truncate text-sm font-semibold">{person.name}</strong>
              <span className="text-sm font-bold">
                {dollars(person.usedMicros)}
                {person.limitMicros !== null && <span className="font-normal text-muted-foreground"> of {dollars(person.limitMicros)}</span>}
              </span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-foreground/10">
              <div className={person.atLimit || person.stopped.length > 0 ? 'h-full bg-amber-500' : 'h-full bg-emerald-500'} style={{ width: `${share}%` }} />
            </div>
            <span className={line ? 'text-xs text-amber-500' : 'text-xs text-muted-foreground'}>{line ?? `${person.steps.toLocaleString('en')} steps`}</span>
          </div>
        );
      })}
    </section>
  );
}

/**
 * One group of these limits. The page reads the meter's settings once and saves them; this only reads this month's App use, again after
 * every save (`saves`). Nothing renders until the settings are read: the page says once when they could not be.
 */
export function SpendingLimits({ part, settings, onSave, saves = 0 }: { part: 'apps' | 'computers' | 'speech'; settings: MeterSettings | null; onSave: (change: MeterSettings) => Promise<boolean>; saves?: number }) {
  const [report, setReport] = useState<AppUseReport | null>(null);
  const [reportFailed, setReportFailed] = useState(false);

  // Only the newest read is shown: one that began before a save may answer after the one that followed it
  const reads = useRef(0);

  async function loadReport() {
    if (part === 'computers') return;
    const read = ++reads.current;
    setReportFailed(false);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch('/api/admin/app-use');
      if (!response.ok) throw new Error('load');
      const body = (await response.json()) as AppUseReport;
      if (!body?.everyone || !Array.isArray(body.people)) throw new Error('load');
      if (read === reads.current) setReport(body);
    } catch {
      if (read === reads.current) setReportFailed(true);
    }
  }

  useEffect(() => {
    loadReport();
    // Read again after a save; loadReport depends on nothing but the part, which never changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saves]);

  // A negative value is the "leave it empty" card: empty is saved as null
  const save = (id: string, value: number) => onSave({ [id]: value < 0 ? null : Math.round(value * scaleOf(id)) });

  if (!settings) return null;
  // Figures from before a read that failed are not shown as this month's
  const current = reportFailed ? null : report;
  if (part === 'computers') return <LimitGroup title="Computers, shared limits" limits={computerSharedRows(settings)} onChange={save} />;
  if (part === 'speech') {
    return (
      <>
        <LimitGroup title="Speech on Universe AI" limits={speechRows(settings, current)} onChange={save} />
        {reportFailed && <LoadError label="this month’s speech use" retry={loadReport} />}
      </>
    );
  }
  return (
    <>
      <LimitGroup title="Apps, this month" note={current ? `Starts again on ${day(current.month.end)}.` : undefined} limits={appLimitRows(settings, current)} onChange={save} />
      {reportFailed ? <LoadError label="this month’s App use" retry={loadReport} /> : report ? <People report={report} /> : <LoadingRows label="this month’s App use" rows={2} />}
    </>
  );
}
