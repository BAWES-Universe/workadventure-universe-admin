import { tokenForRepo } from './github/access';
import { gitHubRequest } from './github/api';
import { existingGitHub } from './github/connection';
import { REPORT_REPO } from './report-codes';

/** Publication is the operator's explicit approval in the repository. A URL alone proves nothing. */
export async function verifiedReportIssue(owner: string, url: string, title: string): Promise<boolean> {
  const prefix = 'https://github.com/' + REPORT_REPO + '/issues/';
  const number = url.slice(prefix.length);
  if (!url.startsWith(prefix) || !/^[1-9]\d*$/.test(number)) return false;
  const connection = await existingGitHub(owner);
  const token = connection ? await tokenForRepo(connection.id, REPORT_REPO) : null;
  const response = await gitHubRequest<{ html_url: string; pull_request?: unknown; title: string; state: string }>(
    token?.status === 'ok' ? token.token : null, '/repos/' + REPORT_REPO + '/issues/' + number,
  );
  return response.ok && !response.data.pull_request && response.data.html_url === url && response.data.state === 'open' && response.data.title === title;
}

type Listed = { html_url: string; title: string; body?: string | null; pull_request?: unknown };

/**
 * Opens the approved draft with the operator's own GitHub connection, never a bot's. This report's open issue (same title, carrying its
 * mark) is linked instead of opening a second one (a retry after a lost answer finds it), and nothing is created when the list can't be
 * read. Null when it can't be done.
 */
export async function createReportIssue(owner: string, { title, body, mark }: { title: string; body: string; mark: string }): Promise<string | null> {
  try {
    const connection = await existingGitHub(owner);
    const token = connection ? await tokenForRepo(connection.id, REPORT_REPO) : null;
    if (token?.status !== 'ok') return null;
    const issues = '/repos/' + REPORT_REPO + '/issues';
    const listed = await gitHubRequest<Listed[]>(token.token, issues + '?state=open&sort=created&direction=desc&per_page=100');
    if (!listed.ok || !Array.isArray(listed.data)) return null;
    const same = listed.data.find((one) => !one.pull_request && one.title === title && one.body?.split(/\r?\n/).includes(mark));
    const url = same ? same.html_url : await gitHubRequest<Listed>(token.token, issues, { method: 'POST', body: { title, body } }).then((made) => (made.ok ? made.data.html_url : null));
    return url && url.startsWith('https://github.com/' + REPORT_REPO + '/issues/') ? url : null;
  } catch {
    return null;
  }
}
