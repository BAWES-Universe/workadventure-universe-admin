/**
 * The shapes the Issues page reads, shared by the server (lib/issues.ts) and the screens. Words are made on the screen from these fixed
 * codes and counts, so nothing a person typed travels as a title or a cause.
 */
import type { BackupProblem } from './server-types';

export const ISSUE_TABS = ['new', 'working', 'fixed'] as const;
export type IssueTab = (typeof ISSUE_TABS)[number];
export type IssueState = IssueTab | 'not_a_problem';

export type IssueSource = 'limit' | 'computer' | 'ai' | 'replies' | 'check' | 'codejobs' | 'backup' | 'pages' | 'voice' | 'player' | 'brick';
/** What it did: stopped somebody's work, left something unfinished, or was reported by a person. */
export type IssueEffect = 'stopped' | 'unfinished' | 'reported';

export interface Issue {
  /** Stable for the same cause, and safe in an address: `<source>.<code>` or `<source>.<code>.<scope>`. */
  key: string;
  source: IssueSource;
  effect: IssueEffect;
  /** A fixed word for the cause. */
  code: string;
  times: number;
  /** Null where the record does not say who. */
  people: number | null;
  bricks: number | null;
  /** How many community pages a page check is about. */
  pages?: number;
  lastAt: string;
  state: IssueState;
  cameBack: boolean;
  /** The GitHub issue opened for it. */
  issue: string | null;
  /** Where the row leads. */
  href: string;
  /** A backup that failed or is late: which one, why, and when it last worked. */
  backup?: { source: string; problem: BackupProblem; goodAt: string | null };
  /** A player report: the room or world it was made in, and what the reporter wrote to the admins. */
  place?: string;
  quote?: string;
  /** A failed AI reply: whether it was on a person's own key and not on Universe's providers. */
  ownKey?: boolean;
  /** A Brick report: the words already made from its codes. */
  headline?: string;
  sentence?: string;
  headlineAr?: string;
  sentenceAr?: string;
}

/** Page checks the monthly amount is holding back now. */
export const PAGES_WAITING = ['month_empty', 'month_used', 'no_price', 'amount_unread'];

/** A stop that is still on is never marked away: it leaves the page when what stopped it is put right. */
export const leavesByItself = (issue: Pick<Issue, 'source' | 'code'>) =>
  issue.source === 'codejobs' || issue.source === 'backup' || (issue.source === 'pages' && (PAGES_WAITING.includes(issue.code) || issue.code === 'model_stopped_in_use'));

export interface IssueList {
  state: IssueTab;
  counts: Record<IssueTab, number>;
  issues: Issue[];
}

export interface IssueMeter {
  usedMicros: number;
  limitMicros: number;
  /** When the month's count starts again. */
  resetsAt: string;
}

export interface IssueDetail extends Issue {
  /** How full the limit is, for a limit that was reached. */
  meter: IssueMeter | null;
  /** Names are given for limit issues only; every other issue says how many, never who. */
  who: { name: string; times: number; brick: string | null }[];
  each: { at: string; label: string | null; times: number }[];
  /** The model a failed reply was asked of. */
  models: string[];
  /** The page that changes what caused it, when one can. */
  fix: { href: string; kind: 'limit' | 'ai' | 'safety' | 'server' | 'decisions' } | null;
  /** Code jobs are stopped for everyone, and the page offers to turn them back on. */
  resume?: boolean;
  /** Exactly what Open an issue would post: codes and counts only. */
  draft: { title: string; body: string } | null;
}
