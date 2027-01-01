// What a Brick report says beyond its code: the facts the bot server sent with it, and what Orbit can say truthfully from them.
// Counts, closed values and a model id only, never anything a person or a model wrote. Used by the screens, so no server imports here.
import { reportTool } from './report-codes';

export const LIMIT_SET_BY = ['universe', 'key', 'brick'] as const;
export const AI_TYPES = ['openai', 'anthropic', 'lmstudio'] as const;

/** A reply cut off at its length limit: tokens used, the longest allowed, how many were thinking and who set the limit, each only when known. */
export interface ReplyFacts {
  used: number;
  limit?: number;
  thinking?: number;
  by?: (typeof LIMIT_SET_BY)[number];
}
/** The kind of model it ran on, without its name. `custom`: at an address its owner typed. */
export interface AiFacts {
  type: (typeof AI_TYPES)[number];
  custom: boolean;
}
export interface RunFacts {
  /** From the start of the reply until the step stopped. */
  ms?: number;
  /** From the start of the reply to the model's first word or call. */
  firstMs?: number;
  /** The HTTP status the failed call answered with. */
  http?: number;
  /** The Brick's own tools that ran before the step, in order (`app` for any App). */
  before?: string[];
  /** The same step worked again before the report was sent. */
  workedLater?: boolean;
  /** A save got no answer: it may or may not have been kept. */
  unconfirmed?: boolean;
}

export interface ReportFacts {
  reference: string;
  hour: string;
  version: string | null;
  retried: boolean;
  model: string | null;
  ownKey: boolean | null;
  reply: ReplyFacts | null;
  ai: AiFacts | null;
  run: RunFacts | null;
  /** The report's own reason, where the problem holds reports grouped in under another. */
  code?: string | null;
}

const WRITES: ReadonlySet<string> = new Set(['make_artifact', 'change_artifact', 'make_file']);
export const isCutOff = (code: string | null) => !!code && code.endsWith('_cut_off');

export type Work = 'nothing' | 'unconfirmed';
/** The person's work, only when it is known. A step that worked later leaves nothing to say. */
export function personsWork(report: Pick<ReportFacts, 'run'>, code: string | null, operation: string, failure: string): Work | null {
  if (!WRITES.has(reportTool(operation)) || report.run?.workedLater) return null;
  if (report.run?.unconfirmed) return 'unconfirmed';
  if (code?.endsWith('_unconfirmed')) return 'unconfirmed';
  if (isCutOff(code)) return 'nothing';
  return failure === 'timed_out' ? 'unconfirmed' : null;
}

export type Step = 'writing' | 'saving';
export function stepOf(code: string | null, operation: string): Step | null {
  if (isCutOff(code)) return 'writing';
  return WRITES.has(reportTool(operation)) ? 'saving' : null;
}

export type Stop = 'length' | 'timeout' | 'stale' | 'unknown' | 'service_error' | 'refused';
/** The kind of stop, only where the code, the failure or the service's answer says it. */
export function stopOf(report: Pick<ReportFacts, 'run'>, code: string | null, failure: string): Stop | null {
  if (isCutOff(code)) return 'length';
  if (failure === 'timed_out') return 'timeout';
  if (code === 'stale_job') return 'stale';
  if (code === 'start_unknown') return 'unknown';
  if ((report.run?.http ?? 0) >= 500) return 'service_error';
  return failure === 'not_allowed' ? 'refused' : null;
}

/** The share of the reply's limit that went on thinking, as a whole percent; null when the service didn't say. */
export function thinkingPercent(reply: ReplyFacts | null): number | null {
  if (!reply?.thinking) return null;
  return Math.min(100, Math.round((reply.thinking / Math.max(reply.limit ?? reply.used, reply.thinking)) * 100));
}

export type Dimension = 'model' | 'paid' | 'version';
/** One value of a dimension, how many of the reports have it, out of how many that say. */
export interface Count {
  value: string;
  n: number;
}
export type Shared =
  | { key: 'reached' | 'thinking' | 'retried'; n: number; known: number; unknown: number }
  | { key: Dimension; value: string; n: number; known: number; unknown: number };
export interface Differing {
  key: Dimension;
  values: Count[];
  unknown: number;
}

/** A report that ran on its owner's own model, whose name is not kept. */
export const OWN_MODEL = '';

const DIMENSIONS: Record<Dimension, (report: ReportFacts) => string | null> = {
  model: (r) => r.model ?? (r.ownKey === true ? OWN_MODEL : null),
  paid: (r) => (r.ownKey === null ? null : r.ownKey ? 'own' : 'universe'),
  version: (r) => r.version,
};

/** What the reports of one problem share, and where they differ. Each counts only the reports that know. Nothing for a single report. */
export function compareReports(reports: ReportFacts[], code: string | null): { share: Shared[]; differ: Differing[] } {
  const share: Shared[] = [];
  const differ: Differing[] = [];
  const total = reports.length;
  if (total < 2) return { share, differ };
  const add = (key: 'reached' | 'thinking' | 'retried', n: number, known: number) => {
    if (known > 0 && n * 2 >= known) share.push({ key, n, known, unknown: total - known });
  };
  if (isCutOff(code)) {
    // Each report's own reason: one grouped in under another did not reach the limit
    add('reached', reports.filter((r) => isCutOff(r.code ?? code)).length, total);
    const known = reports.filter((r) => thinkingPercent(r.reply) !== null);
    add('thinking', known.filter((r) => thinkingPercent(r.reply)! >= 50).length, known.length);
  }
  add('retried', reports.filter((r) => r.retried).length, total);
  for (const key of Object.keys(DIMENSIONS) as Dimension[]) {
    const counts = new Map<string, number>();
    for (const report of reports) {
      const value = DIMENSIONS[key](report);
      if (value !== null) counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    const known = [...counts.values()].reduce((sum, n) => sum + n, 0);
    const values = [...counts].map(([value, n]) => ({ value, n })).sort((a, b) => b.n - a.n || a.value.localeCompare(b.value));
    // Owners' own models are not one model: they are never said to be shared
    if (values.length === 1 && known > 1 && !(key === 'model' && values[0].value === OWN_MODEL)) share.push({ key, value: values[0].value, n: known, known, unknown: total - known });
    else if (values.length > 1) differ.push({ key, values, unknown: total - known });
  }
  return { share, differ };
}
