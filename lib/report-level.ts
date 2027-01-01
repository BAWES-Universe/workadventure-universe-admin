/**
 * How urgent a problem is, as a rule in words (merged votes of 30 December 2026), counted over the last 7 days with each person once:
 * - High: it stopped the work for 3 different people, or it came back after a fix and stopped 2, or one of the facts that can't wait.
 * - Medium: any other problem that ever stopped the work (also for one person, also after a quiet week), or that slowed 3 people.
 * The 7 days decide only High.
 * - Low: the rest. Ideas have no level.
 * No points and no model. Pure, so the list, the problem page, the alerts and the tests read one rule.
 */

export type Level = 'high' | 'medium' | 'low';
export const LEVELS = ['high', 'medium', 'low'] as const;
export const levelRank = (level: Level | null): number => (level === 'high' ? 3 : level === 'medium' ? 2 : level === 'low' ? 1 : 0);

/** What is High at once, for one person. `unsaved` is "we couldn't confirm that it was saved", shown as Needs checking until known. */
export const FACTS = ['unsaved', 'lost', 'private', 'charged', 'unasked'] as const;
export type Fact = (typeof FACTS)[number];

/** Never offered for a public GitHub issue: something private was shown, or something was done without a yes. */
export const publicIssueAllowed = (facts: readonly Fact[]): boolean => !facts.includes('private') && !facts.includes('unasked');

export interface LevelReport {
  /** Who it happened to (see personOf). */
  person: string;
  effect: string;
  at: Date;
  /** The same step worked later in that reply: it slowed them and did not stop them. */
  workedLater?: boolean;
  fact?: Fact | null;
}

/** One person once: all Bricks of one owner are one person, and guests, who can't be told apart, are one per Brick owner. */
export function personOf(note: { personKey: string | null; ownerHash: string | null; ownerId: string | null; botId: string | null }): string {
  const owner = note.ownerId ?? note.botId ?? '';
  if (note.ownerHash || !note.personKey) return `o:${owner}`;
  return note.personKey.startsWith('g:') ? `g:${owner}` : note.personKey;
}

export const effectOf = (report: { effect: string; workedLater?: boolean }): string => (report.effect === 'stopped' && report.workedLater ? 'slowed' : report.effect);

const WEEK = 7 * 24 * 60 * 60 * 1000;

/** Why the rule gave its level: the words on the problem's page come from this. */
export type LevelWhy = 'fact' | 'three' | 'back' | 'stopped' | 'slowed' | 'low' | 'idea';

export interface Rated {
  level: Level | null;
  why: LevelWhy;
  /** Different people in the last 7 days: everyone, those it stopped, those it only slowed. */
  peopleThisWeek: number;
  stoppedPeople: number;
  slowedPeople: number;
  /** Over every report: how many it stopped. */
  stoppedReports: number;
  /** A mark on the row; it doesn't change the level. */
  rising: boolean;
}

export function rate(reports: LevelReport[], problem: { kind: string; cameBack: boolean; firstSeenAt: Date; stoppedEver?: boolean; slowedEver?: boolean }, now: Date): Rated {
  const since = now.getTime() - WEEK;
  const week = reports.filter((r) => r.at.getTime() >= since);
  const lastWeek = reports.filter((r) => r.at.getTime() < since && r.at.getTime() >= since - WEEK).length;
  const stopped = new Set(week.filter((r) => effectOf(r) === 'stopped').map((r) => r.person));
  const slowed = new Set(week.filter((r) => effectOf(r) === 'slowed' && !stopped.has(r.person)).map((r) => r.person));
  const counted = {
    peopleThisWeek: new Set(week.map((r) => r.person)).size,
    stoppedPeople: stopped.size,
    slowedPeople: slowed.size,
    stoppedReports: reports.filter((r) => effectOf(r) === 'stopped').length,
    // At least 3 this week and at least half more than last week. None last week counts too when the problem is older than that
    rising: week.length >= 3 && week.length >= lastWeek * 1.5 && (lastWeek > 0 || problem.firstSeenAt.getTime() < since - WEEK),
  };
  const of = (level: Level | null, why: LevelWhy): Rated => ({ ...counted, level, why });
  if (problem.kind === 'idea') return of(null, 'idea');
  // A fact holds while the problem is open, however old its report is: the caller gives the reports since it was last closed
  if (reports.some((r) => r.fact)) return of('high', 'fact');
  if (stopped.size >= 3) return of('high', 'three');
  if (problem.cameBack && stopped.size >= 2) return of('high', 'back');
  // Stopped work is never Low: `stoppedEver` speaks for reports older than the two weeks read here
  if (problem.stoppedEver || counted.stoppedReports > 0) return of('medium', 'stopped');
  // Like `stoppedEver`: only High is decided by the 7 days
  if (slowed.size >= 3 || problem.slowedEver) return of('medium', 'slowed');
  return of('low', 'low');
}

/** Ignored until it gets worse: back when the level goes up, or when as many new people as before have it, at least 2. */
export function gotWorse(ignored: { level: Level | null; people: number }, now: { level: Level | null; newPeople: number }): boolean {
  return levelRank(now.level) > levelRank(ignored.level) || now.newPeople >= Math.max(2, ignored.people);
}

/** Low and Medium close by themselves after 30 quiet days. Not High, not Working on, not ideas, not a fix that isn't live. */
export const QUIET_DAYS = 30;
export function quietEnough(problem: { state: string; kind: string; level: Level | null; lastSeenAt: Date }, now: Date): boolean {
  return problem.state === 'new' && problem.kind !== 'idea' && problem.level !== 'high' && now.getTime() - problem.lastSeenAt.getTime() >= QUIET_DAYS * 24 * 60 * 60 * 1000;
}
