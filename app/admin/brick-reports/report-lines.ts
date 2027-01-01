// The lines a report screen shows, made from the report's facts. The same lines go into "Copy for an agent", so both say one thing.
import type { ProblemDetail } from '@/lib/brick-reports';
import { isCutOff, stepOf, stopOf, thinkingPercent, type Count, type Differing, type ReportFacts, type Shared, type Dimension } from '@/lib/report-facts';
import { issuePreview } from '@/lib/report-codes';
import { reportDoing } from '@/lib/report-words';
import { day, hourOf } from './shared';
import { figure, screenWords } from './brick-reports-words';

export type Line = [label: string, value: string];
export type Report = ProblemDetail['occurrences'][number];

/** The model as it may be said: Universe's own by its name, an owner's own only as that. Null when the report doesn't say. */
export function modelOf(report: ReportFacts, ar: boolean): string | null {
  const t = screenWords(ar);
  return report.model ?? (report.ownKey === true ? t.ownModel : null);
}

function kindOfModel(report: ReportFacts, ar: boolean): string | null {
  // Only for a model with no name to show: what kind of service it is
  if (report.model || report.ownKey !== true || !report.ai) return null;
  const t = screenWords(ar);
  return [t.aiType[report.ai.type], report.ai.custom || report.ai.type === 'lmstudio' ? t.customAddress : '', report.reply?.thinking ? t.thinkingWasUsed : ''].filter(Boolean).join(ar ? '، ' : ', ');
}

export const paidBy = (ownKey: boolean, ar: boolean) => (ownKey ? screenWords(ar).ownKey : screenWords(ar).universeAi);

export function factLines(problem: ProblemDetail, report: Report, ar: boolean): Line[] {
  const t = screenWords(ar);
  const lines: Line[] = [[t.itWas, reportDoing({ tool: report.operation, area: problem.area, appName: report.operation === problem.operation ? problem.appName : null }, ar)]];
  const model = modelOf(report, ar);
  if (model) lines.push([t.model, model]);
  const kind = kindOfModel(report, ar);
  if (kind) lines.push([t.kindOfModel, kind]);
  if (report.ownKey !== null) lines.push([t.paidBy, paidBy(report.ownKey, ar)]);
  lines.push([t.triedAgain, report.retried ? t.yes : t.no]);
  if (report.version) lines.push([t.version, report.version]);
  return lines;
}

const duration = (ms: number, ar: boolean) => screenWords(ar).seconds(ms < 10_000 ? Math.round(ms / 100) / 10 : Math.round(ms / 1000));

export function technicalLines(problem: ProblemDetail, report: Report, ar: boolean): Line[] {
  const t = screenWords(ar);
  const lines: Line[] = [];
  // This report's own reason: grouped in, it may not be the problem's
  const code = report.code ?? problem.code;
  const step = stepOf(code, report.operation);
  if (step) lines.push([t.step, t.steps[step]]);
  if (report.run?.before?.length) lines.push([t.stepsBefore, report.run.before.join(', ')]);
  const stop = stopOf(report, code, report.failure);
  if (stop) lines.push([t.stopReason, t.stops[stop]]);
  if (report.run?.http) lines.push([t.errorCode, `HTTP ${report.run.http} (${String(report.run.http)[0]}xx)`]);
  if (report.run?.firstMs !== undefined) lines.push([t.firstWord, duration(report.run.firstMs, ar)]);
  if (report.run?.ms !== undefined) lines.push([t.stoppedAfter, duration(report.run.ms, ar)]);
  if (report.run?.workedLater) lines.push([t.laterTryWorked, t.yes]);
  if (report.version) lines.push([t.version, report.version]);
  lines.push([t.firstSeen, day(problem.firstSeenAt, ar)], [t.lastSeen, day(problem.lastSeenAt, ar)]);
  if (problem.cameBack) lines.push([t.cameBack, t.yes]);
  lines.push([t.reportNumber, report.reference]);
  return lines;
}

/** How the reply was used, as a sentence, with who set the limit when that is known. */
export function replySentence(report: ReportFacts, ar: boolean): string {
  const t = screenWords(ar);
  const reply = report.reply;
  if (!reply) return '';
  const percent = thinkingPercent(reply);
  const first = !reply.limit ? '' : percent !== null ? t.thinkingUsed(percent, reply.limit) : t.replyUsed(reply.used, reply.limit);
  return [first, reply.limit && reply.by ? t.setBy[reply.by] : ''].filter(Boolean).join(' ');
}

const valueWords = (key: Dimension, value: string, ar: boolean) => {
  const t = screenWords(ar);
  if (key === 'paid') return value === 'own' ? t.ownKey : t.universeAi;
  return key === 'model' && !value ? t.ownersOwn : value;
};

export function sharedLine(shared: Shared, ar: boolean): Line {
  const t = screenWords(ar);
  const label = 'value' in shared ? `${shared.key === 'model' ? t.model : shared.key === 'paid' ? t.paidBy : t.version}: ${valueWords(shared.key, shared.value, ar)}` : t.shared[shared.key];
  return [label, t.countOfKnown(shared.n, shared.known, shared.unknown)];
}

export function differingLine({ key, values, unknown }: Differing, ar: boolean): Line {
  const t = screenWords(ar);
  // In the middle of a count, "own key" takes no capital
  const one = ({ value, n }: Count) => (key === 'version' ? t.onVersion(n, value) : `${figure(n, ar)} ${key === 'paid' && value === 'own' ? t.ownKeyCount : valueWords(key, value, ar)}`);
  const parts = values.map(one);
  if (unknown) parts.push(t.notKnown(unknown));
  return [key === 'model' ? t.model : key === 'paid' ? t.paidBy : t.version, parts.join(' · ')];
}

/** What an agent is handed: the public draft's codes and counts, then each given report's facts. In English, like the codes. */
export function agentText(problem: ProblemDetail, reports: Report[]): string {
  const draft = issuePreview(problem);
  const about = reports.map((report) => {
    const lines: Line[] = [...factLines(problem, report, false), ...technicalLines(problem, report, false)];
    if (report.reply) lines.push(['How the reply was used', [isCutOff(report.code ?? problem.code) ? 'cut off.' : '', replySentence(report, false), `Used ${report.reply.used} tokens.`, report.reply.thinking ? `Thinking ${report.reply.thinking}.` : ''].filter(Boolean).join(' ')]);
    const seen = new Set<string>();
    return [`${report.reference} · ${hourOf(report.hour, false)}`, ...lines.filter(([label]) => !seen.has(label) && !!seen.add(label)).map(([label, value]) => `${label}: ${value}`)].join('\n');
  });
  return [draft.title, draft.body, ...about].join('\n\n');
}
