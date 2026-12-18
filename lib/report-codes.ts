// Wire vocabulary shared with the bot server. App keys, unrecognised tools and tool output never become diagnostic dimensions.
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
  return [tool + '_' + failure];
}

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

export function issuePreview(row: { operation: string; code: string | null; failure: string; stoppedWork: boolean; times: number; events: number; version: string | null }) {
  const tool = reportTool(row.operation);
  const failure = ['failed', 'signed_out', 'timed_out', 'not_allowed', 'no_result', 'missing_ability', 'corrected', 'idea', 'repeated'].includes(row.failure) ? row.failure : 'failed';
  const reason = row.code && reasonsFor(tool, failure).includes(row.code) ? row.code : 'unknown';
  const title = '[Brick] ' + tool + ' · ' + reason + ' · ' + failure;
  const body = [
    'impact=' + (row.stoppedWork ? 'stopped' : 'other'),
    'reports=' + Number(row.times),
    'events=' + Number(row.events),
    'version=' + (row.version && VERSION.test(row.version) ? row.version : 'unknown'),
  ].join('\n');
  return { title, body, url: 'https://github.com/' + REPORT_REPO + '/issues/new?' + new URLSearchParams({ title, body }) };
}
