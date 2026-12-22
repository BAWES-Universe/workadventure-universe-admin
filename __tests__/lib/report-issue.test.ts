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
const listed = (n: number, over: Record<string, unknown> = {}) => ({ html_url: url(n), title: draft.title, body: draft.body, state: 'open', ...over });
const made = (n: number) => answers({ html_url: url(n) }, 201);

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(existingGitHub).mockResolvedValue({ id: 'conn' });
  jest.mocked(tokenForRepo).mockResolvedValue({ status: 'ok', token: 'operator-token' } as never);
});

it('creates the draft as shown, with the operator’s token', async () => {
  api.mockResolvedValueOnce(answers([])).mockResolvedValueOnce(made(7));
  expect(await createReportIssue('operator', draft)).toEqual({ issue: url(7) });
  expect(existingGitHub).toHaveBeenCalledWith('operator');
  expect(api).toHaveBeenLastCalledWith('operator-token', `/repos/${REPORT_REPO}/issues`, { method: 'POST', body: { title: draft.title, body: draft.body } });
});

it('links this report’s own open issue instead of opening a second one, even retitled or saved with Windows line ends', async () => {
  api.mockResolvedValueOnce(answers([listed(3, { title: 'Sign-in keeps dropping', body: draft.body.replace(/\n/g, '\r\n') })]));
  expect(await createReportIssue('operator', draft)).toEqual({ issue: url(3) });
  expect(api).toHaveBeenCalledTimes(1);
});

it('looks past the first hundred open issues', async () => {
  const hundred = Array.from({ length: 100 }, (_, i) => listed(1000 + i, { body: 'something else' }));
  api.mockResolvedValueOnce(answers(hundred)).mockResolvedValueOnce(answers([listed(4)]));
  expect(await createReportIssue('operator', draft)).toEqual({ issue: url(4) });
  expect(api).toHaveBeenLastCalledWith('operator-token', `/repos/${REPORT_REPO}/issues?state=open&sort=created&direction=desc&per_page=100&page=2`);
});

it('takes the issue the report linked before, while it is open and carries its mark', async () => {
  api.mockResolvedValueOnce(answers(listed(5)));
  expect(await createReportIssue('operator', draft, url(5))).toEqual({ issue: url(5) });
  expect(api).toHaveBeenCalledTimes(1);
  api.mockResolvedValueOnce(answers(listed(5, { state: 'closed' }))).mockResolvedValueOnce(answers([])).mockResolvedValueOnce(made(9));
  expect(await createReportIssue('operator', draft, url(5))).toEqual({ issue: url(9) });
});

it('does not take another report’s issue that reads the same: two Apps are never named, so their titles match', async () => {
  expect(other.title).toBe(draft.title);
  api.mockResolvedValueOnce(answers([listed(3, { body: other.body })])).mockResolvedValueOnce(made(8));
  expect(await createReportIssue('operator', draft)).toEqual({ issue: url(8) });
});

it('a pasted link must carry this report’s mark', async () => {
  api.mockResolvedValueOnce(answers(listed(3, { body: other.body })));
  expect(await verifiedReportIssue('operator', url(3), draft.mark)).toBe(false);
  api.mockResolvedValueOnce(answers(listed(3)));
  expect(await verifiedReportIssue('operator', url(3), draft.mark)).toBe(true);
});

it('says to open it by hand only when nothing was sent or GitHub plainly refused', async () => {
  jest.mocked(existingGitHub).mockResolvedValueOnce(null);
  expect(await createReportIssue('operator', draft)).toBe('no_github');
  jest.mocked(tokenForRepo).mockResolvedValueOnce({ status: 'reconnect', reason: 'x' } as never);
  expect(await createReportIssue('operator', draft)).toBe('no_github');
  expect(api).not.toHaveBeenCalled();
  api.mockResolvedValueOnce(answers({ message: 'Not Found' }, 404));
  expect(await createReportIssue('operator', draft)).toBe('no_github');
  api.mockResolvedValueOnce(answers([])).mockResolvedValueOnce(answers({ message: 'Resource not accessible' }, 403));
  expect(await createReportIssue('operator', draft)).toBe('no_github');
});

it('asks for another press when GitHub did not answer clearly, and creates nothing it can’t check first', async () => {
  for (const list of [answers(null, 502), answers({ message: 'rate limit' }, 403, true)]) {
    api.mockReset();
    api.mockResolvedValueOnce(list);
    expect(await createReportIssue('operator', draft)).toBe('unavailable');
    expect(api).toHaveBeenCalledTimes(1);
  }
  api.mockReset();
  api.mockResolvedValueOnce(answers([])).mockRejectedValueOnce(new Error('timed out'));
  expect(await createReportIssue('operator', draft)).toBe('unavailable');
  api.mockResolvedValueOnce(answers([])).mockResolvedValueOnce(answers({}, 500));
  expect(await createReportIssue('operator', draft)).toBe('unavailable');
  api.mockResolvedValueOnce(answers([])).mockResolvedValueOnce(answers({ html_url: 'https://example.invalid/1' }, 201));
  expect(await createReportIssue('operator', draft)).toBe('unavailable');
});

it('opens nothing when the open issues can’t all be seen, and looks only at those touched since the case began', async () => {
  const hundred = Array.from({ length: 100 }, (_, i) => listed(1000 + i, { body: 'something else' }));
  api.mockResolvedValue(answers(hundred));
  expect(await createReportIssue('operator', draft, null, { since: '2026-12-02T00:00:00.000Z' })).toBe('unavailable');
  expect(api).toHaveBeenCalledTimes(10);
  expect(api.mock.calls.every(([, path, init]) => !init && path.endsWith('&since=2026-12-01T00%3A00%3A00.000Z'))).toBe(true);
});

it('starts no GitHub request once its time is up', async () => {
  expect(await createReportIssue('operator', draft, null, { until: Date.now() - 1 })).toBe('unavailable');
  expect(api).not.toHaveBeenCalled();
});
