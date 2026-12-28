/**
 * Opening a Brick report's issue with the operator's own GitHub connection: one issue per report, nothing created when in doubt.
 */
jest.mock('@/lib/github/api', () => ({ gitHubRequest: jest.fn() }));
jest.mock('@/lib/github/access', () => ({ tokenForRepo: jest.fn() }));
jest.mock('@/lib/github/connection', () => ({ existingGitHub: jest.fn() }));

import { tokenForRepo } from '@/lib/github/access';
import { gitHubRequest } from '@/lib/github/api';
import { existingGitHub } from '@/lib/github/connection';
import { issuePreview, REPORT_REPO } from '@/lib/report-codes';
import { createReportIssue, verifiedReportIssue } from '@/lib/report-issue';

const url = (n: number) => `https://github.com/${REPORT_REPO}/issues/${n}`;
const row = { operation: 'app:gmail', code: 'app_signed_out', failure: 'signed_out', area: 'apps', stoppedWork: true, times: 2, bricks: 1, retried: 0, events: 0, version: null };
const draft = issuePreview({ ...row, id: 'report-one' });
const other = issuePreview({ ...row, operation: 'app:slack', id: 'report-two' });
const api = jest.mocked(gitHubRequest);
const answers = (data: unknown, status = 200, rateLimited?: boolean) => ({ ok: status < 300, status, location: null, data, rateLimited }) as never;
const listed = (n: number, over: Record<string, unknown> = {}) => ({ html_url: url(n), title: draft.title, body: draft.body, state: 'open', created_at: new Date().toISOString(), ...over });
const made = (n: number) => answers({ html_url: url(n) }, 201);
const found = (items: unknown[], over: Record<string, unknown> = {}) => answers({ total_count: items.length, incomplete_results: false, items, ...over });
/** The search holds nothing for this mark: what every new report starts from. */
const notSearched = () => api.mockResolvedValueOnce(found([]));
const hundredOthers = (over: Record<string, unknown> = {}) => Array.from({ length: 100 }, (_, i) => listed(1000 + i, { body: 'something else', ...over }));
const newest = (page: number) => `/repos/${REPORT_REPO}/issues?state=all&sort=created&direction=desc&per_page=100&page=${page}`;

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(existingGitHub).mockResolvedValue({ id: 'conn' });
  jest.mocked(tokenForRepo).mockResolvedValue({ status: 'ok', token: 'operator-token' } as never);
});

it('creates the draft as shown, with the operator’s token', async () => {
  notSearched().mockResolvedValueOnce(answers([])).mockResolvedValueOnce(made(7));
  expect(await createReportIssue('operator', draft)).toEqual({ issue: url(7) });
  expect(existingGitHub).toHaveBeenCalledWith('operator');
  expect(api).toHaveBeenLastCalledWith('operator-token', `/repos/${REPORT_REPO}/issues`, { method: 'POST', body: { title: draft.title, body: draft.body } });
});

it('links this report’s own open issue instead of opening a second one, even retitled or saved with Windows line ends', async () => {
  api.mockResolvedValueOnce(found([listed(3, { title: 'Sign-in keeps dropping', body: draft.body.replace(/\n/g, '\r\n') })]));
  expect(await createReportIssue('operator', draft)).toEqual({ issue: url(3) });
  expect(api).toHaveBeenCalledTimes(1);
});

it('finds an older issue by its mark, so none is skipped when others close while looking', async () => {
  api.mockResolvedValueOnce(found([listed(4, { created_at: '2026-01-01T00:00:00Z' })]));
  expect(await createReportIssue('operator', draft, null, { since: '2025-12-30T00:00:00.000Z' })).toEqual({ issue: url(4) });
  const asked = decodeURIComponent(api.mock.calls[0][1]);
  expect(asked).toBe(`/search/issues?per_page=100&q=repo:${REPORT_REPO} is:issue is:open in:body "${draft.mark}"`);
});

it('finds one so new that the search does not hold it, past the first hundred of the newest', async () => {
  notSearched().mockResolvedValueOnce(answers(hundredOthers())).mockResolvedValueOnce(answers([listed(4)]));
  expect(await createReportIssue('operator', draft)).toEqual({ issue: url(4) });
  expect(api).toHaveBeenLastCalledWith('operator-token', newest(2));
});

it('reads the newest only back to when the case began, or a day', async () => {
  notSearched().mockResolvedValueOnce(answers(hundredOthers({ created_at: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString() }))).mockResolvedValueOnce(made(6));
  expect(await createReportIssue('operator', draft, null, { since: '2025-01-01T00:00:00.000Z' })).toEqual({ issue: url(6) });
  expect(api).toHaveBeenCalledTimes(3);
  api.mockClear();
  // A case that began now: anything from before it (with a day for the clocks) cannot be its issue
  notSearched().mockResolvedValueOnce(answers(hundredOthers({ created_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() }))).mockResolvedValueOnce(made(6));
  expect(await createReportIssue('operator', draft, null, { since: new Date().toISOString() })).toEqual({ issue: url(6) });
  expect(api).toHaveBeenCalledTimes(3);
});

it('takes the issue the report linked before, while it is open and carries its mark', async () => {
  api.mockResolvedValueOnce(answers(listed(5)));
  expect(await createReportIssue('operator', draft, url(5))).toEqual({ issue: url(5) });
  expect(api).toHaveBeenCalledTimes(1);
  api.mockResolvedValueOnce(answers(listed(5, { state: 'closed' }))).mockResolvedValueOnce(found([])).mockResolvedValueOnce(answers([])).mockResolvedValueOnce(made(9));
  expect(await createReportIssue('operator', draft, url(5))).toEqual({ issue: url(9) });
});

it('does not take another report’s issue that reads the same: two Apps are never named, so their titles match', async () => {
  expect(other.title).toBe(draft.title);
  api.mockResolvedValueOnce(found([listed(3, { body: other.body })])).mockResolvedValueOnce(answers([listed(3, { body: other.body })])).mockResolvedValueOnce(made(8));
  expect(await createReportIssue('operator', draft)).toEqual({ issue: url(8) });
});

it('a pasted link must carry this report’s mark', async () => {
  api.mockResolvedValueOnce(answers(listed(3, { body: other.body })));
  expect(await verifiedReportIssue('operator', url(3), draft.mark)).toBe(false);
  api.mockResolvedValueOnce(answers(listed(3)));
  expect(await verifiedReportIssue('operator', url(3), draft.mark)).toBe(true);
});

it('says to open it by hand only once it has seen that no issue is there', async () => {
  jest.mocked(existingGitHub).mockResolvedValueOnce(null);
  notSearched().mockResolvedValueOnce(answers([]));
  expect(await createReportIssue('operator', draft)).toBe('no_github');
  jest.mocked(tokenForRepo).mockResolvedValueOnce({ status: 'reconnect', reason: 'x' } as never);
  notSearched().mockResolvedValueOnce(answers([]));
  expect(await createReportIssue('operator', draft)).toBe('no_github');
  // The public repository was read without a token, and nothing was written
  expect(api.mock.calls.every(([token, , init]) => token === null && !init)).toBe(true);
  notSearched().mockResolvedValueOnce(answers([])).mockResolvedValueOnce(answers({ message: 'Resource not accessible' }, 403));
  expect(await createReportIssue('operator', draft)).toBe('no_github');
});

it('finds the issue an earlier press opened, though the connection is gone or refused since', async () => {
  jest.mocked(existingGitHub).mockResolvedValueOnce(null);
  api.mockResolvedValueOnce(found([listed(3)]));
  expect(await createReportIssue('operator', draft)).toEqual({ issue: url(3) });
  api.mockResolvedValueOnce(answers({ message: 'Resource not accessible' }, 403)).mockResolvedValueOnce(found([listed(3)]));
  expect(await createReportIssue('operator', draft)).toEqual({ issue: url(3) });
  expect(api).toHaveBeenLastCalledWith(null, expect.stringContaining('/search/issues?'));
});

it('a lookup that fails or is rejected does not show that no issue is there', async () => {
  jest.mocked(existingGitHub).mockResolvedValue(null);
  for (const answer of [answers({ message: 'rate limit' }, 403, true), answers({ message: 'Validation Failed' }, 422), answers(null, 502)]) {
    api.mockReset();
    api.mockResolvedValueOnce(answer);
    expect(await createReportIssue('operator', draft)).toBe('unavailable');
    api.mockReset();
    notSearched().mockResolvedValueOnce(answer);
    expect(await createReportIssue('operator', draft)).toBe('unavailable');
    api.mockReset();
    api.mockResolvedValueOnce(answer);
    expect(await createReportIssue('operator', draft, url(5))).toBe('unavailable');
  }
  jest.mocked(existingGitHub).mockResolvedValue({ id: 'conn' });
  jest.mocked(tokenForRepo).mockResolvedValueOnce({ status: 'unavailable' } as never);
  api.mockReset();
  expect(await createReportIssue('operator', draft)).toBe('unavailable');
  expect(api).not.toHaveBeenCalled();
});

it('asks for another press when GitHub did not answer clearly, and creates nothing it can’t check first', async () => {
  for (const search of [answers(null, 502), answers({ message: 'rate limit' }, 403, true), found([], { incomplete_results: true }), found([], { total_count: 101 }), answers({})]) {
    api.mockReset();
    api.mockResolvedValueOnce(search);
    expect(await createReportIssue('operator', draft)).toBe('unavailable');
    expect(api).toHaveBeenCalledTimes(1);
  }
  api.mockReset();
  notSearched().mockResolvedValueOnce(answers(null, 502));
  expect(await createReportIssue('operator', draft)).toBe('unavailable');
  expect(api).toHaveBeenCalledTimes(2);
  api.mockReset();
  notSearched().mockResolvedValueOnce(answers([])).mockRejectedValueOnce(new Error('timed out'));
  expect(await createReportIssue('operator', draft)).toBe('unavailable');
  notSearched().mockResolvedValueOnce(answers([])).mockResolvedValueOnce(answers({}, 500));
  expect(await createReportIssue('operator', draft)).toBe('unavailable');
  notSearched().mockResolvedValueOnce(answers([])).mockResolvedValueOnce(answers({ html_url: 'https://example.invalid/1' }, 201));
  expect(await createReportIssue('operator', draft)).toBe('unavailable');
});

it('opens nothing when the recent issues can’t all be seen', async () => {
  api.mockResolvedValue(answers(hundredOthers()));
  notSearched();
  expect(await createReportIssue('operator', draft)).toBe('unavailable');
  expect(api).toHaveBeenCalledTimes(11);
  expect(api.mock.calls.every(([, , init]) => !init)).toBe(true);
});

it('starts no GitHub request once its time is up, not even for the issue it linked before', async () => {
  expect(await createReportIssue('operator', draft, url(5), { until: Date.now() - 1 })).toBe('unavailable');
  expect(api).not.toHaveBeenCalled();
  expect(tokenForRepo).not.toHaveBeenCalled();
  // Time that runs out while the token is fetched
  const until = Date.now() + 1000;
  const clock = jest.spyOn(Date, 'now').mockReturnValue(until - 1);
  jest.mocked(tokenForRepo).mockImplementationOnce(async () => {
    clock.mockReturnValue(until + 1);
    return { status: 'ok', token: 'operator-token' } as never;
  });
  expect(await createReportIssue('operator', draft, url(5), { until })).toBe('unavailable');
  expect(api).not.toHaveBeenCalled();
  clock.mockRestore();
});
