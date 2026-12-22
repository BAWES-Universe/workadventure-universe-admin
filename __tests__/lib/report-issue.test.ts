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
import { createReportIssue } from '@/lib/report-issue';

const url = (n: number) => `https://github.com/${REPORT_REPO}/issues/${n}`;
const row = { operation: 'app:gmail', code: 'app_signed_out', failure: 'signed_out', area: 'apps', stoppedWork: true, times: 2, bricks: 1, retried: 0, events: 0, version: null };
const draft = issuePreview({ ...row, id: 'report-one' });
const api = jest.mocked(gitHubRequest);
const answers = (data: unknown, ok = true) => ({ ok, status: ok ? 200 : 500, location: null, data }) as never;

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(existingGitHub).mockResolvedValue({ id: 'conn' });
  jest.mocked(tokenForRepo).mockResolvedValue({ status: 'ok', token: 'operator-token' } as never);
});

it('creates the draft as shown, with the operator’s token', async () => {
  api.mockResolvedValueOnce(answers([])).mockResolvedValueOnce(answers({ html_url: url(7) }));
  expect(await createReportIssue('operator', draft)).toBe(url(7));
  expect(existingGitHub).toHaveBeenCalledWith('operator');
  expect(api).toHaveBeenLastCalledWith('operator-token', `/repos/${REPORT_REPO}/issues`, { method: 'POST', body: { title: draft.title, body: draft.body } });
});

it('links this report’s own open issue instead of opening a second one, even after GitHub saved it with Windows line ends', async () => {
  api.mockResolvedValueOnce(answers([{ html_url: url(3), title: draft.title, body: draft.body.replace(/\n/g, '\r\n') }]));
  expect(await createReportIssue('operator', draft)).toBe(url(3));
  expect(api).toHaveBeenCalledTimes(1);
});

it('does not take another report’s issue that reads the same: two Apps are never named, so their titles match', async () => {
  const other = issuePreview({ ...row, operation: 'app:slack', id: 'report-two' });
  expect(other.title).toBe(draft.title);
  api.mockResolvedValueOnce(answers([{ html_url: url(3), title: other.title, body: other.body }])).mockResolvedValueOnce(answers({ html_url: url(8) }));
  expect(await createReportIssue('operator', draft)).toBe(url(8));
});

it('creates nothing without a connection, a token, or a list of what is already open', async () => {
  jest.mocked(existingGitHub).mockResolvedValueOnce(null);
  expect(await createReportIssue('operator', draft)).toBeNull();
  jest.mocked(tokenForRepo).mockResolvedValueOnce({ status: 'reconnect', reason: 'x' } as never);
  expect(await createReportIssue('operator', draft)).toBeNull();
  expect(api).not.toHaveBeenCalled();
  api.mockResolvedValueOnce(answers(null, false));
  expect(await createReportIssue('operator', draft)).toBeNull();
  expect(api).toHaveBeenCalledTimes(1);
});

it('answers nothing when GitHub refuses, throws, or returns an address outside the repository', async () => {
  api.mockResolvedValueOnce(answers([])).mockResolvedValueOnce(answers({}, false));
  expect(await createReportIssue('operator', draft)).toBeNull();
  api.mockRejectedValueOnce(new Error('offline'));
  expect(await createReportIssue('operator', draft)).toBeNull();
  api.mockResolvedValueOnce(answers([])).mockResolvedValueOnce(answers({ html_url: 'https://example.invalid/1' }));
  expect(await createReportIssue('operator', draft)).toBeNull();
});
