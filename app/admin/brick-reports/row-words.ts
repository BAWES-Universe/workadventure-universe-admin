/** What one row of the list says, and which rows the filters and the search keep. No React: the list and its tests read these. */
import { areaName, reportHeadline, reportSentence } from '@/lib/report-words';
import type { CloseWay, ProblemRow } from './brick-reports-types';
import { factWords, screenWords, states, tabWords } from './brick-reports-words';
import { day, wordsOf } from './shared';
import type { ListView } from './list-data';

export interface Bit {
  text: string;
  /** How it is coloured: stopped work (amber), trouble (red), rising (violet), fixed (green), or just bold. */
  tone?: 'stopped' | 'alert' | 'rising' | 'good' | 'strong';
}

/** A title is kept in English, so in Arabic it is made again from our own fixed words. */
export const headlineOf = (row: Pick<ProblemRow, 'code' | 'operation' | 'failure' | 'area' | 'appName' | 'title'>, ar: boolean) =>
  row.code || ar ? reportHeadline(wordsOf(row), ar) : row.title;

const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
export const dayOrToday = (iso: string, ar: boolean, now = new Date()) => (sameDay(new Date(iso), now) ? screenWords(ar).today : day(iso, ar));

/** "game v0.5.11" or "Orbit v0.5.11"; null when a setting fixed it or nothing says. */
export function releaseOf(row: Pick<ProblemRow, 'release' | 'fixKind'>, ar: boolean): string | null {
  if (!row.release || row.fixKind === 'setting') return null;
  const t = screenWords(ar);
  return `${row.fixKind === 'orbit' ? t.orbit : t.game} ${row.release}`;
}

/** How a closed problem was closed, in one phrase. */
export function closedAs(row: ProblemRow, ar: boolean): Bit {
  const t = screenWords(ar);
  if (row.state === 'fixed') {
    const release = releaseOf(row, ar);
    return { text: release ? t.fixedIn(release) : row.fixKind === 'setting' ? t.fixedBySetting : t.fixedState, tone: 'good' };
  }
  if (row.state === 'ignored') return { text: t.ignoredUntil, tone: 'strong' };
  if (row.state === 'same_as') return { text: `${t.sameAs} ${row.into ? headlineOf({ ...row.into }, ar) : ''}`.trim(), tone: 'strong' };
  return { text: states(ar)[row.state], tone: 'strong' };
}

export function who(person: ProblemRow['closedBy'], ar: boolean): string | null {
  return person ? (person.you ? screenWords(ar).you : person.name) : null;
}

const partBits = (row: ProblemRow, ar: boolean): Bit[] => {
  const t = screenWords(ar);
  return [{ text: areaName(row.area, ar) }, ...(row.stoppedWork ? [{ text: t.stoppedWork, tone: 'stopped' } as Bit] : [])];
};

const factBits = (row: ProblemRow, ar: boolean): Bit[] => row.facts.map((fact) => ({ text: factWords(ar)[fact].mark, tone: 'alert' }));

/** The one mark that says what changed: it came back, it is rising, or it is new in the newest version. */
function markOf(row: ProblemRow, ar: boolean): Bit[] {
  const t = screenWords(ar);
  if (row.cameBack) return [{ text: t.problemReturned, tone: 'alert' }];
  if (row.rising) return [{ text: t.rising, tone: 'rising' }];
  if (row.startedInNewest && row.firstVersion) return [{ text: `${t.firstReportedIn} ${row.firstVersion}`, tone: 'strong' }];
  return [];
}

function countBits(row: ProblemRow, ar: boolean): Bit[] {
  const t = screenWords(ar);
  const since = row.cameBack ? row.sinceClosed : null;
  if (since && since.reports > 0) return [{ text: t.reportsCount(since.reports) }, { text: t.peopleSince(since.peopleSince) }];
  return [{ text: t.reportsCount(row.times) }, { text: t.peopleCount(row.people) }];
}

function closedCounts(row: ProblemRow, ar: boolean): Bit[] {
  const t = screenWords(ar);
  const since = row.sinceClosed ?? { reports: 0, people: 0, peopleThen: row.people, peopleSince: 0 };
  const reports = { text: t.reportsCount(row.times) };
  if (row.state === 'quiet') return [reports, { text: t.quietFor }];
  if (row.state === 'same_as') return [{ text: t.movedThere(row.times) }];
  if (row.state === 'ignored' || row.state === 'not_planned') {
    const asked = row.state === 'not_planned' && (row.kind === 'idea' || row.kind === 'cant_do');
    return [{ text: asked ? t.peopleAsked(since.peopleThen) : t.peopleThen(since.peopleThen) }, { text: since.people ? t.moreSince(since.people) : t.noneSince }];
  }
  if (since.reports) return [reports, { text: t.reportsSince(since.reports) }];
  return [reports, { text: row.state === 'fixed' && releaseOf(row, ar) ? t.noneSinceFix : t.noneSince }];
}

export function rowLines(row: ProblemRow, ar: boolean, searching: boolean, now = new Date()): { date: string; second: Bit[]; third: Bit[] } {
  const t = screenWords(ar);
  const tab: Bit[] = searching ? [{ text: tabWords(ar)[row.tab], tone: 'strong' }] : [];
  if (row.tab === 'closed') {
    const by = who(row.closedBy, ar);
    const second: Bit[] = [closedAs(row, ar), ...(searching ? [] : row.state === 'quiet' ? [{ text: t.closedByItself }] : by ? [{ text: by }] : [])];
    return { date: dayOrToday(row.closedAt ?? row.lastSeenAt, ar, now), second: [...tab, ...second], third: closedCounts(row, ar) };
  }
  const date = dayOrToday(row.lastSeenAt, ar, now);
  if (row.state === 'fixed') {
    const release = releaseOf(row, ar);
    return {
      date,
      second: [...tab, { text: t.fixReady, tone: 'good' }, ...(release ? [{ text: t.waitingFor(release) }] : [])],
      third: [{ text: t.reportsCount(row.times) }, { text: t.toldWhenLive }],
    };
  }
  const onIt: Bit[] = !searching && row.state === 'working' && row.onIt ? [{ text: t.youSince(row.onIt.you ? null : row.onIt.name, dayOrToday(row.onIt.since, ar, now)), tone: 'strong' }] : [];
  const facts = factBits(row, ar);
  // Who is on it and what can't wait say enough for one line
  const second = onIt.length && facts.length ? [...onIt, ...facts] : [...tab, ...onIt, ...partBits(row, ar), ...facts, ...(searching ? [] : markOf(row, ar))];
  return { date, second, third: countBits(row, ar) };
}

export const closeWayOf = (row: ProblemRow): CloseWay | null => (row.tab === 'closed' ? (row.state as CloseWay) : null);

export type Filters = Pick<ListView, 'part' | 'kind' | 'way' | 'newSince' | 'tab'>;

/** Whether the filters keep this row. On the Closed tab the second filter is how it was closed; elsewhere it is the kind. */
export function keeps(row: ProblemRow, view: Filters): boolean {
  if (view.part && row.area !== view.part) return false;
  if (view.tab === 'closed' ? view.way && closeWayOf(row) !== view.way : view.kind && row.kind !== view.kind) return false;
  return !view.newSince || row.startedInNewest;
}

/** Every word typed must be somewhere in what the row and its page say. */
export function matches(row: ProblemRow, query: string, ar: boolean): boolean {
  const text = [headlineOf(row, ar), row.title, row.code ? reportSentence(wordsOf(row), ar) : '', areaName(row.area, ar), row.appName ?? '', row.code ?? '', row.operationKey, row.done ?? '']
    .join(' ')
    .toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every((word) => text.includes(word));
}

export const REPORT_NUMBER = /^\s*#?\s*(?:RC-?)?[0-9a-f]{8}\s*$/i;

export type GroupKey = 'high' | 'medium' | 'low' | 'idea';
export const GROUPS: GroupKey[] = ['high', 'medium', 'low', 'idea'];

/** The open problems by urgency: within a group, those stopping the most people first, then the most recent. Ideas: most asked first. */
export function grouped(rows: ProblemRow[]): Record<GroupKey, ProblemRow[]> {
  const out: Record<GroupKey, ProblemRow[]> = { high: [], medium: [], low: [], idea: [] };
  for (const row of rows) out[row.kind === 'idea' ? 'idea' : (row.level ?? 'low')].push(row);
  const recent = (a: ProblemRow, b: ProblemRow) => b.lastSeenAt.localeCompare(a.lastSeenAt);
  for (const key of GROUPS) out[key].sort((a, b) => (key === 'idea' ? b.people - a.people : b.stoppedPeople - a.stoppedPeople || b.peopleThisWeek - a.peopleThisWeek) || recent(a, b));
  return out;
}

/** The order the list shows: the open tabs group by group, the Closed tab by when it was closed. */
export function inOrder(rows: ProblemRow[], tab: ListView['tab']): ProblemRow[] {
  if (tab === 'closed') return [...rows].sort((a, b) => (b.closedAt ?? b.lastSeenAt).localeCompare(a.closedAt ?? a.lastSeenAt));
  const groups = grouped(rows);
  return GROUPS.flatMap((key) => groups[key]);
}
