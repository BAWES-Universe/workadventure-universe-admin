import { tokenForRepo } from './github/access';
import { gitHubRequest } from './github/api';
import { existingGitHub } from './github/connection';
import { REPORT_REPO } from './report-codes';

type Listed = { html_url: string; title: string; state: string; body?: string | null; pull_request?: unknown };

const ISSUES = '/repos/' + REPORT_REPO + '/issues';
const PREFIX = 'https://github.com/' + REPORT_REPO + '/issues/';
/** Pages of open issues (100 each, pull requests among them) looked through for this report's issue. Only those touched since the report's case began. */
const PAGES = 10;

/** The report's own issue: open, not a pull request, carrying its mark on a line of its own. A title can be shared or edited; the mark can't. */
const carries = (issue: Listed, mark: string) => !issue.pull_request && issue.state === 'open' && !!issue.body?.split(/\r?\n/).includes(mark);

const numberOf = (url: string) => {
  const number = url.slice(PREFIX.length);
  return url.startsWith(PREFIX) && /^[1-9]\d*$/.test(number) ? number : null;
};

async function operatorToken(owner: string) {
  const connection = await existingGitHub(owner);
  return connection ? await tokenForRepo(connection.id, REPORT_REPO) : null;
}

/** Publication is the operator's explicit approval in the repository. A URL alone proves nothing. */
export async function verifiedReportIssue(owner: string, url: string, mark: string): Promise<boolean> {
  const number = numberOf(url);
  if (!number) return false;
  const token = await operatorToken(owner);
  const response = await gitHubRequest<Listed>(token?.status === 'ok' ? token.token : null, ISSUES + '/' + number);
  return response.ok && response.data.html_url === url && carries(response.data, mark);
}

/**
 * `no_github`: nothing was opened and their connection can't do it, so opening it by hand is safe. `unavailable`: GitHub did not answer
 * clearly, so it may or may not exist; pressing Create again finds it by its mark and never opens a second.
 */
export type CreatedIssue = { issue: string } | 'no_github' | 'unavailable';

const refused = (answer: { ok: boolean; status: number; rateLimited?: boolean }) =>
  !answer.ok && answer.status >= 400 && answer.status < 500 && answer.status !== 408 && !answer.rateLimited ? 'no_github' : 'unavailable';

/** When to look from and when to give up: `since` is the case's first report, `until` the latest moment a request may still start. */
export type Search = { since?: string; until?: number };

/**
 * Opens the approved draft with the operator's own GitHub connection, never a bot's. This report's open issue (the one it linked before,
 * or any carrying its mark) is linked instead of opening a second one, and nothing is created when the open issues can't all be read.
 */
export async function createReportIssue(
  owner: string,
  { title, body, mark }: { title: string; body: string; mark: string },
  linked?: string | null,
  { since, until = Infinity }: Search = {},
): Promise<CreatedIssue> {
  // A day earlier, for a clock that differs from GitHub's
  const from = since ? '&since=' + encodeURIComponent(new Date(new Date(since).getTime() - 24 * 60 * 60 * 1000).toISOString()) : '';
  const late = () => Date.now() > until;
  try {
    const token = await operatorToken(owner);
    if (token?.status !== 'ok') return token?.status === 'unavailable' ? 'unavailable' : 'no_github';
    const before = linked ? numberOf(linked) : null;
    if (before) {
      const one = await gitHubRequest<Listed>(token.token, ISSUES + '/' + before);
      if (one.ok && carries(one.data, mark)) return { issue: PREFIX + before };
      if (!one.ok && one.status !== 404 && one.status !== 410) return refused(one);
    }
    let all = false;
    for (let page = 1; page <= PAGES && !all; page++) {
      if (late()) return 'unavailable';
      const listed = await gitHubRequest<Listed[]>(token.token, ISSUES + '?state=open&sort=created&direction=desc&per_page=100&page=' + page + from);
      if (!listed.ok || !Array.isArray(listed.data)) return refused(listed);
      const same = listed.data.find((one) => carries(one, mark));
      if (same) return numberOf(same.html_url) ? { issue: same.html_url } : 'unavailable';
      all = listed.data.length < 100;
    }
    // Not all of them seen: it may be there, so nothing is opened
    if (!all || late()) return 'unavailable';
    const made = await gitHubRequest<Listed>(token.token, ISSUES, { method: 'POST', body: { title, body } });
    if (!made.ok) return refused(made);
    return numberOf(made.data.html_url) ? { issue: made.data.html_url } : 'unavailable';
  } catch {
    return 'unavailable';
  }
}
