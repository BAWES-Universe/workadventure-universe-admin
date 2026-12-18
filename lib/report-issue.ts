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
