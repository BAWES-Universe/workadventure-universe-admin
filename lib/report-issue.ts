import { tokenForRepo } from './github/access';
import { gitHubRequest } from './github/api';
import { existingGitHub } from './github/connection';
import { REPORT_REPO } from './report-codes';

type Listed = { html_url: string; title: string; state: string; body?: string | null; pull_request?: unknown; created_at?: string };
type Found = { total_count: number; incomplete_results: boolean; items: Listed[] };

const ISSUES = '/repos/' + REPORT_REPO + '/issues';
const PREFIX = 'https://github.com/' + REPORT_REPO + '/issues/';
/** Pages of the newest issues (100 each, pull requests among them) read for one the search index may not hold yet. */
const PAGES = 10;
const DAY = 24 * 60 * 60 * 1000;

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
 * `no_github`: no issue carries the mark and their connection can't open one, so opening it by hand is safe. `unavailable`: GitHub did not
 * answer clearly, so it may or may not exist; pressing Create again finds it by its mark and never opens a second.
 */
export type CreatedIssue = { issue: string } | 'no_github' | 'unavailable';

const refused = (answer: { ok: boolean; status: number; rateLimited?: boolean }) =>
  !answer.ok && answer.status >= 400 && answer.status < 500 && answer.status !== 408 && !answer.rateLimited ? 'no_github' : 'unavailable';

/** When the case began and when to give up: `since` is the case's first report, `until` the latest moment a request may still start. */
export type Search = { since?: string; until?: number };

/**
 * Opens the approved draft with the operator's own GitHub connection, never a bot's. This report's open issue (the one it linked before,
 * or any carrying its mark) is linked instead of opening a second one, and nothing is created when that can't be checked.
 *
 * Looked for in two ways, neither of which loses an issue when others close meanwhile: GitHub's search for the mark, wherever the issue
 * sits, then the newest issues in any state, for one so recent that the search does not hold it yet.
 */
export async function createReportIssue(
  owner: string,
  { title, body, mark }: { title: string; body: string; mark: string },
  linked?: string | null,
  { since, until = Infinity }: Search = {},
): Promise<CreatedIssue> {
  const late = () => Date.now() > until;
  const found = (issue: Listed): CreatedIssue => (numberOf(issue.html_url) ? { issue: issue.html_url } : 'unavailable');
  try {
    if (late()) return 'unavailable';
    const token = await operatorToken(owner);
    if (token?.status === 'unavailable') return 'unavailable';
    const own = token?.status === 'ok' ? token.token : null;
    // The repository is public: with no connection, or one that is refused, what is already there can still be looked for
    const read = async <T>(path: string) => {
      if (late()) return null;
      const answer = await gitHubRequest<T>(own, path);
      if (answer.ok || !own || refused(answer) !== 'no_github' || late()) return answer;
      return gitHubRequest<T>(null, path);
    };
    const before = linked ? numberOf(linked) : null;
    if (before) {
      const one = await read<Listed>(ISSUES + '/' + before);
      if (one?.ok && carries(one.data, mark)) return { issue: PREFIX + before };
      if (!one || (!one.ok && one.status !== 404 && one.status !== 410)) return 'unavailable';
    }

    const query = `repo:${REPORT_REPO} is:issue is:open in:body "${mark}"`;
    const searched = await read<Found>('/search/issues?per_page=100&q=' + encodeURIComponent(query));
    if (!searched?.ok || !Array.isArray(searched.data?.items)) return 'unavailable';
    const match = searched.data.items.find((one) => carries(one, mark));
    if (match) return found(match);
    // A search GitHub cut short, or one with more than a page of matches, has not ruled it out
    if (searched.data.incomplete_results || searched.data.total_count > searched.data.items.length) return 'unavailable';

    // Back a day at most, and never before the case began (with a day for a clock that differs from GitHub's)
    const oldest = Math.max(Date.now() - DAY, since ? Date.parse(since) - DAY : 0);
    let all = false;
    for (let page = 1; page <= PAGES && !all; page++) {
      const listed = await read<Listed[]>(ISSUES + '?state=all&sort=created&direction=desc&per_page=100&page=' + page);
      if (!listed?.ok || !Array.isArray(listed.data)) return 'unavailable';
      const same = listed.data.find((one) => carries(one, mark));
      if (same) return found(same);
      all = listed.data.length < 100 || Date.parse(listed.data[listed.data.length - 1].created_at ?? '') < oldest;
    }
    // Not all of the recent ones seen: it may be there, so nothing is opened
    if (!all) return 'unavailable';
    // None is there
    if (!own) return 'no_github';
    if (late()) return 'unavailable';
    const made = await gitHubRequest<Listed>(own, ISSUES, { method: 'POST', body: { title, body } });
    if (!made.ok) return refused(made);
    return found(made.data);
  } catch {
    return 'unavailable';
  }
}
