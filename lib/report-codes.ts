// Wire vocabulary shared with the bot server. App keys, unrecognised tools and tool output never become diagnostic dimensions.
import { reportHeadline, reportSentence } from './report-words';

export const REPORT_TOOLS = Object.freeze([
  'none', 'other', 'app', 'offer_app', 'use_computer', 'computer_jobs', 'pause_computer_job', 'resume_computer_job',
  'computer_job_first', 'cancel_computer_job', 'stop_computer', 'tell_computer_job', 'make_artifact', 'change_artifact',
  'read_artifact', 'list_artifacts', 'set_reminder', 'my_tasks', 'change_task', 'keep_workdays', 'set_briefing', 'set_watch',
  'set_goal', 'find_files', 'open_file', 'send_again', 'start_file_review', 'keep_review_note', 'finish_file_review', 'read_file_review',
  'make_file', 'ask_for_key', 'take_payments_on_page', 'make_brick', 'suggest_brick', 'what_i_remember', 'forget_memory',
  'read_web_page', 'read_page', 'web_search', 'search_web', 'generate_image',
]);

export function reportTool(operation: string): string {
  if (operation.startsWith('app:')) return 'app';
  return REPORT_TOOLS.includes(operation) ? operation : 'other';
}

export function reasonsFor(operation: string, failure: string): string[] {
  const tool = reportTool(operation);
  if (tool === 'use_computer' && failure === 'failed') return ['start_failed', 'stale_job', 'start_unknown', 'start_expired'];
  if (tool === 'app' && failure === 'failed') return ['app_failed', 'app_http_400', 'app_rate_limited'];
  if (tool === 'read_page' && failure === 'failed') return ['page_read_failed'];
  // A page or a file cut off at the reply's length limit has its own reason, so it is its own case
  // A page whose save nobody confirmed is its own case too: it needs checking
  const unconfirmed = tool === 'make_artifact' || tool === 'change_artifact' ? [tool + '_unconfirmed'] : [];
  if (tool === 'make_file' && failure === 'failed') return ['make_file_failed', 'make_file_cut_off'];
  if (unconfirmed.length && failure === 'failed') return [tool + '_failed', tool + '_cut_off', ...unconfirmed];
  if (unconfirmed.length && failure === 'timed_out') return [tool + '_timed_out', ...unconfirmed];
  return [tool + '_' + failure];
}

/** The part a tool belongs to. A report takes its part from the tool that ran; the Brick's own guess counts only when no tool did. */
const TOOL_PARTS: ReadonlyArray<[RegExp, string]> = [
  [/^(app|offer_app)$/, 'apps'],
  [/^(use_computer|computer_jobs|pause_computer_job|resume_computer_job|computer_job_first|cancel_computer_job|stop_computer|tell_computer_job)$/, 'computer'],
  [/^(make_artifact|change_artifact|read_artifact|list_artifacts|take_payments_on_page)$/, 'pages'],
  [/^(find_files|open_file|send_again|start_file_review|keep_review_note|finish_file_review|read_file_review|make_file)$/, 'files'],
  [/^(set_reminder|my_tasks|change_task|keep_workdays|set_briefing|set_watch|set_goal)$/, 'tasks'],
  [/^(what_i_remember|forget_memory)$/, 'memory'],
];
export const partOfTool = (operation: string): string | null => TOOL_PARTS.find(([tools]) => tools.test(reportTool(operation)))?.[1] ?? null;

export const VERSION = /^v?\d+\.\d+\.\d+$/;

/** Whether `running` is the same release as `fix` or a later one (both are major.minor.patch, with or without the v). */
export function versionAtLeast(running: string, fix: string): boolean {
  const parts = (version: string) => version.replace(/^v/, '').split('.').map(Number);
  const [a, b] = [parts(running), parts(fix)];
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}
export const EVENT_KEY = /^[0-9a-f]{32}$/;

export const REPORT_REPO = 'BAWES-Universe/workadventure-universe';

export function issuePreview(row: { id: string; operation: string; code: string | null; failure: string; area: string; stoppedWork: boolean; times: number; bricks: number; retried: number; events: number; version: string | null }) {
  const tool = reportTool(row.operation);
  const failure = ['failed', 'signed_out', 'timed_out', 'not_allowed', 'no_result', 'missing_ability', 'corrected', 'idea', 'repeated'].includes(row.failure) ? row.failure : 'failed';
  const reason = row.code && reasonsFor(tool, failure).includes(row.code) ? row.code : 'unknown';
  // No App name here: a draft goes to a public repository with codes and counts only
  const words = { code: reason, tool, failure, area: row.area };
  const title = '[Brick] ' + reportHeadline(words) + ' (' + tool + ' · ' + reason + ')';
  const count = (n: number, one: string, many: string) => Number(n) + ' ' + (Number(n) === 1 ? one : many);
  // Which report this draft is about. Two reports can share a title (two Apps, never named here), so a retry finds its own issue by this.
  const mark = 'report: ' + row.id.replace(/[^0-9a-z-]/gi, '').slice(0, 64);
  const body = [
    reportSentence(words),
    '',
    (row.stoppedWork ? 'Stopped the work. ' : '') +
      count(row.times, 'report', 'reports') + ' from ' + count(row.bricks, 'Brick', 'Bricks') + ', ' + Number(row.retried) + ' tried again. Version ' +
      (row.version && VERSION.test(row.version) ? row.version : 'unknown') + '. ' + count(row.events, 'diagnostic event', 'diagnostic events') + '.',
    '',
    'tool: ' + tool,
    'code: ' + reason,
    'failure: ' + failure,
    mark,
  ].join('\n');
  return { title, body, mark, url: 'https://github.com/' + REPORT_REPO + '/issues/new?' + new URLSearchParams({ title, body }) };
}

/** Whether a problem says no more than that the step failed: the one of two that is grouped into the other. */
export const onlyFailed = (row: { failure: string; code: string | null }) => row.failure === 'failed' && (row.code === null || /(^app|_)_?failed$/.test(row.code));
