/** @jest-environment jsdom */

import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/** The Brick reports inbox and one problem (mock "Brick reports inbox", screens 1 and 2), in the mock's words. */

const fetchMock = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));
const replace = jest.fn();
jest.mock('@/app/admin/orbit-frame-context', () => ({ useReplacePage: () => replace }));
jest.mock('next/link', () => ({ __esModule: true, default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));
const push = jest.fn();
let params: Record<string, string> = { id: 'p1' };
jest.mock('next/navigation', () => ({ useParams: () => params, useRouter: () => ({ push }) }));

import BrickReportsPage from '@/app/admin/brick-reports/page';
import BrickReportPage from '@/app/admin/brick-reports/[id]/page';
import OneReportPage from '@/app/admin/brick-reports/report/[number]/page';
import type { Inbox, ProblemDetail, ProblemRow } from '@/lib/brick-reports';

const row = (over: Partial<ProblemRow> = {}): ProblemRow => ({
  id: 'p1',
  code: 'page_read_failed',
  failure: 'failed',
  events: 17,
  retried: 4,
  ownKeys: 1,
  knownKeys: 12,
  trend: [1, 2, 0, 0, 2, 2, 0, 4, 1, 2, 3, 1, 2, 2],
  version: 'v1.44.3',
  firstVersion: 'v1.44.3',
  startedInNewest: false,
  issue: null,
  release: null,
  live: false,
  stateAt: '2026-11-26T09:00:00.000Z',
  kind: 'problem',
  area: 'pages',
  operation: 'read_page',
  operationKey: 'read_page',
  appName: null,
  title: 'Links inside pages don’t open',
  state: 'new',
  cameBack: false,
  bricks: 9,
  people: 14,
  times: 22,
  thisWeek: 15,
  lastWeek: 7,
  rising: true,
  stoppedWork: true,
  score: 63,
  level: 'high',
  firstSeenAt: '2026-11-19T08:00:00.000Z',
  lastSeenAt: '2026-11-26T08:00:00.000Z',
  ...over,
});

const ok = (body: unknown, status = 200) => Promise.resolve({ ok: status < 400, status, json: async () => body });

beforeEach(() => {
  fetchMock.mockReset();
  replace.mockReset();
  push.mockReset();
  params = { id: 'p1' };
  window.sessionStorage.clear();
});

const report = (over: Partial<ProblemDetail['occurrences'][number]> = {}): ProblemDetail['occurrences'][number] => ({
  reference: 'RC-1A2B3C4D',
  hour: '2026-11-26T08',
  code: 'page_read_failed',
  eventId: '0'.repeat(32),
  eventUrl: 'https://bawes-co.sentry.io/issues/?query=' + '0'.repeat(32),
  version: 'v1.44.3',
  retried: true,
  model: null,
  ownKey: null,
  reply: null,
  ai: null,
  run: null,
  ...over,
});

describe('the inbox', () => {
  it('shows the tabs with their counts and the rows, highest first, with counts only', async () => {
    const inbox: Inbox = {
      state: 'new',
      counts: { new: 2, working: 3, fixed: 4 },
      problems: [row(), row({ id: 'p2', operation: 'app', code: 'app_signed_out', title: 'Send a weekly summary by email', kind: 'idea', area: 'apps', level: 'low', bricks: 3, people: 3, rising: false })],
    };
    fetchMock.mockImplementation(() => ok(inbox));
    render(<BrickReportsPage />);
    const rows = await screen.findAllByTestId('brick-reports-row');
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/brick-reports?state=new');
    expect(screen.getByText('Reports that stopped work come first, then the most recent.')).toBeTruthy();
    expect(screen.getByTestId('brick-reports-tab-new').textContent).toBe('New 2');
    expect(screen.getByTestId('brick-reports-tab-working').textContent).toBe('Working on 3');
    expect(screen.getByTestId('brick-reports-tab-fixed').textContent).toBe('Fixed 4');
    expect(rows).toHaveLength(2);
    expect(rows[0].getAttribute('href')).toBe('/admin/brick-reports/p1');
    expect(within(rows[0]).queryByText('High')).toBeNull();
    expect(within(rows[0]).getByText('Stopped work')).toBeTruthy();
    expect(within(rows[0]).getByText('22 accepted reports')).toBeTruthy();
    expect(within(rows[0]).getByText('17 diagnostic events')).toBeTruthy();
    expect(within(rows[0]).getByText('Page couldn’t be read')).toBeTruthy();
    expect(within(rows[1]).getByText('An App needs a new sign-in')).toBeTruthy();
  });

  it('another tab reads that tab, and an empty one says so', async () => {
    fetchMock.mockImplementation((url: string) => ok({ state: url.endsWith('fixed') ? 'fixed' : 'new', counts: { new: 1, working: 0, fixed: 0 }, problems: url.endsWith('fixed') ? [] : [row()] }));
    render(<BrickReportsPage />);
    await screen.findAllByTestId('brick-reports-row');
    await act(async () => {
      fireEvent.click(screen.getByTestId('brick-reports-tab-fixed'));
    });
    expect(await screen.findByTestId('brick-reports-empty')).toBeTruthy();
    expect(screen.getByText('No reports marked as fixed yet.')).toBeTruthy();
  });

  it('someone who is not a super admin is sent back to Orbit', async () => {
    fetchMock.mockImplementation(() => ok({ error: 'no' }, 403));
    render(<BrickReportsPage />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/admin'));
  });
});

const detail = (over: Partial<ProblemDetail> = {}): ProblemDetail => ({
  ...row(),
  reasons: [
    { label: 'Stopped the work', points: 5 },
    { label: '9 Bricks', points: 27 },
    { label: '14 people', points: 28 },
    { label: '15 this week, 7 last week', points: 3 },
  ],
  occurrences: [report()],
  withWords: 6,
  retried: 4,
  ...over,
});

describe('one problem', () => {
  it('shows operator hours but keeps samples, event IDs and times out of issue drafts', async () => {
    fetchMock.mockImplementation(() => ok({ ...detail(), sample: ['private sample'] }));
    render(<BrickReportPage />);
    expect(await screen.findByText('Page couldn’t be read')).toBeTruthy();
    expect(screen.getByText(new Date('2026-11-26T08:00:00Z').toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }))).toBeTruthy();
    expect(screen.getByTestId('brick-report-row').getAttribute('href')).toBe('/admin/brick-reports/report/RC-1A2B3C4D');
    expect(screen.getByText('The Brick tried to read a web page and could not.')).toBeTruthy();
    expect(screen.queryByText('private sample')).toBeNull();
    fireEvent.click(screen.getByTestId('brick-report-preview-trigger'));
    const preview = screen.getByTestId('brick-report-preview');
    expect(preview.textContent).toContain('page_read_failed');
    expect(preview.textContent).not.toMatch(/private|Links inside|08:00|00000000/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('shows no words section when nobody added words', async () => {
    fetchMock.mockImplementation(() => ok(detail({ withWords: 0, retried: 0, operation: 'none', code: null })));
    render(<BrickReportPage />);
    expect(await screen.findByText('Earlier report')).toBeTruthy();
    expect(screen.queryByText('In people’s own words')).toBeNull();
    expect(screen.queryByTestId('brick-report-sample')).toBeNull();
  });

  it('moves it to another tab and reads it again', async () => {
    let state: ProblemRow['state'] = 'new';
    fetchMock.mockImplementation((_url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === 'POST') return ok({ error: 'no_github' }, 409);
      if (init?.method === 'PATCH') {
        state = JSON.parse(init.body ?? '{}').state;
        return ok({ state });
      }
      return ok(detail({ state }));
    });
    render(<BrickReportPage />);
    const issue = 'https://github.com/BAWES-Universe/workadventure-universe/issues/99999999';
    fireEvent.click(await screen.findByTestId('brick-report-preview-trigger'));
    fireEvent.click(screen.getByTestId('brick-report-create'));
    await screen.findByLabelText('Issue link');
    fireEvent.change(screen.getByLabelText('Issue link'), { target: { value: issue } });
    fireEvent.click(screen.getByText('Verify and link'));
    await waitFor(() => expect(screen.getByText('Working on')).toBeTruthy());
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/brick-reports/p1', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ state: 'working', issue }) }));
  });

  it('moves an earlier report as it always did: Working on it and Mark fixed, with no issue and no release', async () => {
    let state: ProblemRow['state'] = 'new';
    fetchMock.mockImplementation((_url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === 'PATCH') {
        state = JSON.parse(init.body ?? '{}').state;
        return ok({ state });
      }
      return ok(detail({ state, code: null, operation: 'none' }));
    });
    render(<BrickReportPage />);
    expect(await screen.findByText('Earlier report')).toBeTruthy();
    expect(screen.queryByTestId('brick-report-preview-trigger')).toBeNull();
    fireEvent.click(screen.getByTestId('brick-report-earlier-working'));
    await waitFor(() => expect(screen.getByText('Working on')).toBeTruthy());
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/brick-reports/p1', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ state: 'working' }) }));
    // Working on goes to Fixed with one tap: no release form for an earlier report
    expect(screen.queryByLabelText('Fix release')).toBeNull();
    fireEvent.click(screen.getByTestId('brick-report-earlier-fixed'));
    await waitFor(() => expect(screen.getByText('Fixed')).toBeTruthy());
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/brick-reports/p1', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ state: 'fixed' }) }));
  });

  it('keeps an identifying headline for an earlier report, with "Earlier report" beside it as a badge', async () => {
    fetchMock.mockImplementation(() => ok(detail({ code: null, operation: 'none', title: 'Pages: something failed' })));
    render(<BrickReportPage />);
    expect((await screen.findByRole('heading', { level: 2 })).textContent).toBe('Pages: something failed');
    expect(screen.getByText('Earlier report')).toBeTruthy();
  });

  it('writes every count on an Arabic screen in Arabic digits, and keeps the version and the code as they are', async () => {
    const language = jest.spyOn(window.navigator, 'language', 'get').mockReturnValue('ar-KW');
    fetchMock.mockImplementation(() => ok(detail({ times: 12, bricks: 2, retried: 4, ownKeys: 2, knownKeys: 12, version: 'v0.5.9' })));
    render(<BrickReportPage />);
    const text = (await screen.findByTestId('brick-report-page')).textContent;
    expect(text).toContain('١٢ بلاغًا مقبولًا');
    expect(text).toContain('٢ Bricks');
    expect(text).toContain('أعيدت المحاولة ٤');
    expect(text).toContain('v1.44.3');
    language.mockRestore();
  });

  it('names an earlier report in Arabic for an Arabic reader, since its stored title is English', async () => {
    const language = jest.spyOn(window.navigator, 'language', 'get').mockReturnValue('ar-KW');
    fetchMock.mockImplementation(() => ok(detail({ code: null, operation: 'open_file', operationKey: 'open_file', failure: 'failed', title: 'Failed: Files' })));
    render(<BrickReportPage />);
    expect((await screen.findByRole('heading', { level: 2 })).textContent).toBe('فتح ملف: فشل');
    language.mockRestore();
  });

  it('shows the release check only for a report of the new kind: an earlier fixed one has no release to verify', async () => {
    fetchMock.mockImplementation(() => ok(detail({ state: 'fixed', code: null, operation: 'none', release: null })));
    const first = render(<BrickReportPage />);
    expect(await screen.findByText('Earlier report')).toBeTruthy();
    expect(screen.queryByText(/We haven’t confirmed the fix is live yet/)).toBeNull();
    first.unmount();
    fetchMock.mockImplementation(() => ok(detail({ state: 'fixed', release: 'v1.44.4', live: false })));
    render(<BrickReportPage />);
    expect(await screen.findByText(/We haven’t confirmed the fix is live yet/)).toBeTruthy();
  });

  it('Mark fixed sends the working state it was shown, and says the notice can be sent again', async () => {
    fetchMock.mockImplementation((_url: string, init?: { method?: string; body?: string }) => (init?.method === 'PATCH' ? ok({ state: 'fixed' }) : ok(detail({ state: 'working', issue: 'https://github.com/BAWES-Universe/workadventure-universe/issues/99999999' }))));
    render(<BrickReportPage />);
    expect(await screen.findByText('When we confirm the fix is live, we notify the Brick owners who reported this in their own chat. They may receive it again if we don’t get confirmation of delivery.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Fix release'), { target: { value: 'v1.44.4' } });
    fireEvent.click(screen.getByText('Mark as fixed'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/admin/brick-reports/p1', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ state: 'fixed', release: 'v1.44.4', since: '2026-11-26T09:00:00.000Z' }) })));
  });

  it('a move refused because the case moved on reloads it, and the next try carries what is there now', async () => {
    const issue = 'https://github.com/BAWES-Universe/workadventure-universe/issues/99999999';
    let stateAt = '2026-11-26T09:00:00.000Z';
    fetchMock.mockImplementation((_url: string, init?: { method?: string; body?: string }) => {
      if (init?.method !== 'PATCH') return ok(detail({ state: 'working', issue, stateAt }));
      if (JSON.parse(init.body ?? '{}').since === stateAt) return ok({ state: 'fixed' });
      return ok({ error: 'Evidence required' }, 409);
    });
    render(<BrickReportPage />);
    await screen.findByLabelText('Fix release');
    // Another operator moved it to New and back to Working on since
    stateAt = '2026-11-27T09:00:00.000Z';
    fireEvent.change(screen.getByLabelText('Fix release'), { target: { value: 'v1.44.4' } });
    fireEvent.click(screen.getByText('Mark as fixed'));
    expect(await screen.findByRole('alert')).toBeTruthy();
    await waitFor(() => expect((screen.getByText('Mark as fixed') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByText('Mark as fixed'));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/brick-reports/p1', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ state: 'fixed', release: 'v1.44.4', since: stateAt }) }));
  });

  it.each([
    [404, 'This report was taken back.'],
    [500, 'Brick reports'],
  ])('keeps the address of an issue it could not link on screen when the reload answers %s', async (status, words) => {
    const issue = 'https://github.com/BAWES-Universe/workadventure-universe/issues/99999999';
    let created = false;
    fetchMock.mockImplementation((url: string) => {
      if (url.endsWith('/issue')) {
        created = true;
        return ok({ error: 'moved', issue }, 409);
      }
      return created ? ok({ error: 'gone' }, status) : ok(detail());
    });
    render(<BrickReportPage />);
    fireEvent.click(await screen.findByTestId('brick-report-preview-trigger'));
    fireEvent.click(screen.getByTestId('brick-report-create'));
    await waitFor(() => expect(screen.queryByTestId('brick-report-page')).toBeNull());
    expect((await screen.findByText('Open the issue')).getAttribute('href')).toBe(issue);
    expect(screen.getAllByText(words, { exact: false }).length).toBeGreaterThan(0);
  });

  it('a problem with no notes left says so', async () => {
    fetchMock.mockImplementation(() => ok({ error: 'Not found' }, 404));
    render(<BrickReportPage />);
    expect(await screen.findByText('This report was taken back.')).toBeTruthy();
  });

  it('names the App it is about, on the screen only, never in the draft', async () => {
    fetchMock.mockImplementation(() => ok(detail({ operation: 'app', operationKey: 'app:gmail', appName: 'Gmail', area: 'apps', code: 'app_signed_out', failure: 'signed_out' })));
    render(<BrickReportPage />);
    expect((await screen.findByRole('heading', { level: 2 })).textContent).toBe('Gmail needs a new sign-in');
    fireEvent.click(screen.getByTestId('brick-report-preview-trigger'));
    expect(screen.getByTestId('brick-report-preview').textContent).not.toMatch(/gmail/i);
  });

  it('Create the issue opens it in one tap, with no body from the page', async () => {
    let state: ProblemRow['state'] = 'new';
    fetchMock.mockImplementation((url: string, init?: { method?: string }) => {
      if (url.endsWith('/issue') && init?.method === 'POST') {
        state = 'working';
        return ok({ issue: 'https://github.com/BAWES-Universe/workadventure-universe/issues/99999999' });
      }
      return ok(detail({ state }));
    });
    render(<BrickReportPage />);
    fireEvent.click(await screen.findByTestId('brick-report-preview-trigger'));
    fireEvent.click(screen.getByTestId('brick-report-create'));
    await waitFor(() => expect(screen.getByText('Working on')).toBeTruthy());
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/brick-reports/p1/issue', expect.objectContaining({ method: 'POST' }));
    const sent = JSON.parse(fetchMock.mock.calls.find(([url]) => String(url).endsWith('/issue'))![1].body);
    expect(Object.keys(sent)).toEqual(['title', 'body']);
    expect(sent.body).toContain('report: p1');
    expect(screen.queryByTestId('brick-report-preview')).toBeNull();
  });

  it('without a GitHub connection it offers the draft on GitHub and the link box', async () => {
    fetchMock.mockImplementation((url: string) => (url.endsWith('/issue') ? ok({ error: 'no_github' }, 409) : ok(detail())));
    render(<BrickReportPage />);
    fireEvent.click(await screen.findByTestId('brick-report-preview-trigger'));
    fireEvent.click(screen.getByTestId('brick-report-create'));
    expect(await screen.findByText('Open the draft on GitHub')).toBeTruthy();
    expect(screen.getByLabelText('Issue link')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('Not a problem closes it, for an earlier report too, and Back to New undoes it', async () => {
    let state: ProblemRow['state'] = 'new';
    fetchMock.mockImplementation((_url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === 'PATCH') {
        state = JSON.parse(init.body ?? '{}').state;
        return ok({ state });
      }
      return ok(detail({ state, code: null, operation: 'none' }));
    });
    render(<BrickReportPage />);
    fireEvent.click(await screen.findByTestId('brick-report-not-a-problem'));
    await waitFor(() => expect(screen.queryByTestId('brick-report-not-a-problem')).toBeNull());
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/brick-reports/p1', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ state: 'not_a_problem' }) }));
    fireEvent.click(screen.getByText('Move back to New'));
    await waitFor(() => expect(screen.getByTestId('brick-report-not-a-problem')).toBeTruthy());
  });

  it.each([
    ['unavailable', 503, 'GitHub didn’t respond. Select Create the issue again. We’ll reuse the existing issue if it was created.'],
    ['changed', 409, 'The counts changed. Review the updated draft, then select Create the issue.'],
  ])('after %s the Create button stays, with what to do', async (error, status, words) => {
    fetchMock.mockImplementation((url: string) => (url.endsWith('/issue') ? ok({ error }, status) : ok(detail())));
    render(<BrickReportPage />);
    fireEvent.click(await screen.findByTestId('brick-report-preview-trigger'));
    fireEvent.click(screen.getByTestId('brick-report-create'));
    expect(await screen.findByText(words)).toBeTruthy();
    expect(screen.getByTestId('brick-report-create')).toBeTruthy();
    expect(screen.queryByLabelText('Issue link')).toBeNull();
  });

  it('shows where an issue is that the report could no longer take, and closing the draft brings Create back after the by-hand way', async () => {
    const issue = 'https://github.com/BAWES-Universe/workadventure-universe/issues/99999999';
    let answer: object = { error: 'no_github' };
    fetchMock.mockImplementation((url: string) => (url.endsWith('/issue') ? ok(answer, 409) : ok(detail())));
    render(<BrickReportPage />);
    const trigger = await screen.findByTestId('brick-report-preview-trigger');
    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId('brick-report-create'));
    await screen.findByLabelText('Issue link');
    fireEvent.click(trigger);
    fireEvent.click(trigger);
    answer = { error: 'moved', issue };
    fireEvent.click(screen.getByTestId('brick-report-create'));
    expect((await screen.findByText('Open the issue')).getAttribute('href')).toBe(issue);
  });
});

const cutOff = (over: Partial<ProblemDetail> = {}) =>
  detail({
    operation: 'make_artifact',
    operationKey: 'make_artifact',
    code: 'make_artifact_cut_off',
    failure: 'failed',
    times: 3,
    bricks: 2,
    occurrences: [
      report({ code: 'make_artifact_cut_off', reference: 'RC-1A2B3C4D', model: 'model-a', ownKey: false, retried: true, version: 'v0.5.9', reply: { used: 8192, limit: 8192, thinking: 5900, by: 'universe' }, run: { ms: 41200, firstMs: 2300, before: ['read_page'] } }),
      report({ code: 'make_artifact_cut_off', reference: 'RC-5E6F7A8B', model: 'model-a', ownKey: false, retried: true, version: 'v0.5.9', reply: { used: 8192, limit: 8192, thinking: 6000 } }),
      report({ code: 'make_artifact_cut_off', reference: 'RC-9C0D1E2F', ownKey: true, retried: false, version: 'v0.5.8', reply: { used: 4000, limit: 4000 }, ai: { type: 'openai', custom: true } }),
    ],
    ...over,
  });

describe('what the reports share', () => {
  it('counts only the reports that know, and says where they differ', async () => {
    fetchMock.mockImplementation(() => ok(cutOff()));
    render(<BrickReportPage />);
    const share = await screen.findByTestId('brick-report-share');
    expect(share.textContent).toContain('Reached the longest reply3 of 3');
    expect(share.textContent).toContain('Half or more was thinking2 of 2 · 1 not known');
    expect(share.textContent).toContain('Tried again2 of 3');
    const differ = screen.getByTestId('brick-report-differ');
    expect(differ.textContent).toContain('Model2 model-a · 1 owner’s own');
    expect(differ.textContent).toContain('Paid by2 Universe AI · 1 own key');
    expect(differ.textContent).toContain('Version2 on v0.5.9 · 1 on v0.5.8');
  });
});

describe('opening a report by its number', () => {
  const inbox: Inbox = { state: 'new', counts: { new: 0, working: 0, fixed: 0 }, problems: [] };
  const type = async (number: string) => {
    fireEvent.change(await screen.findByTestId('brick-reports-number'), { target: { value: number } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('brick-reports-open'));
    });
  };

  it('goes to the report it finds', async () => {
    fetchMock.mockImplementation((url: string) => ok(url.includes('/report/') ? { report: report() } : inbox));
    render(<BrickReportsPage />);
    await type(' #1a2b3c4d ');
    await waitFor(() => expect(push).toHaveBeenCalledWith('/admin/brick-reports/report/RC-1A2B3C4D'));
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/brick-reports/report/%231a2b3c4d');
  });

  it('says one line for a number with no report, and keeps the list', async () => {
    fetchMock.mockImplementation((url: string) => (url.includes('/report/') ? ok({ error: 'Not found' }, 404) : ok(inbox)));
    render(<BrickReportsPage />);
    await type('RC-00000000');
    expect((await screen.findByRole('alert')).textContent).toBe('We couldn’t find this report. Check the number. It may also have been taken back.');
    expect(screen.getByTestId('brick-reports-empty')).toBeTruthy();
    expect(push).not.toHaveBeenCalled();
  });

  it('comes back to the tab it was on', async () => {
    fetchMock.mockImplementation((url: string) => ok({ ...inbox, state: url.endsWith('fixed') ? 'fixed' : 'new' }));
    const first = render(<BrickReportsPage />);
    await act(async () => {
      fireEvent.click(await screen.findByTestId('brick-reports-tab-fixed'));
    });
    first.unmount();
    fetchMock.mockClear();
    render(<BrickReportsPage />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/admin/brick-reports?state=fixed'));
    expect(fetchMock).not.toHaveBeenCalledWith('/api/admin/brick-reports?state=new');
  });
});

describe('one report', () => {
  const open = async (problem: ProblemDetail, index = 0) => {
    params = { number: problem.occurrences[index].reference };
    fetchMock.mockImplementation(() => ok({ problem, report: problem.occurrences[index] }));
    render(<OneReportPage />);
    return (await screen.findByTestId('brick-report-one')).textContent ?? '';
  };

  it('says what happened, what became of the work, how the reply was used and who set the limit', async () => {
    const text = await open(cutOff());
    expect(text).toContain('The reply reached the longest length allowed, so the page wasn’t finished.');
    expect(text).toContain('The person’s workNothing saved');
    expect(text).toContain('Thinking used 72% of the 8,192 tokens allowed. Universe set this limit.');
    expect(text).toContain('Thinking 5,900Writing 2,292');
    expect(text).toContain('Modelmodel-a');
    expect(text).toContain('Paid byUniverse AI');
    expect(text).toContain('Stopped becauseLength limit');
    expect(text).toContain('Steps beforeread_page');
    expect(text).toContain('Time to first word2.3 s');
    expect(text).toContain('Stopped after41 s');
    expect(screen.getByText('Open in Sentry ↗').getAttribute('href')).toBe('https://bawes-co.sentry.io/issues/?query=' + '0'.repeat(32));
    expect(screen.getByTestId('brick-report-same-problem').getAttribute('href')).toBe('/admin/brick-reports/p1');
  });

  it('names no owner’s own model, only its kind, and leaves out what is not known', async () => {
    const text = await open(cutOff(), 2);
    expect(text).toContain('ModelOwner’s own model');
    expect(text).toContain('KindOpenAI-compatible, custom address');
    expect(text).toContain('The reply used 4,000 of the 4,000 tokens allowed.');
    expect(text).not.toContain('set this limit');
    expect(text).not.toContain('Thinking 0');
    expect(text).not.toContain('Time to first word');
  });

  it('says nothing about the work once a later try saved it, and can’t confirm a save that got no answer', async () => {
    const problem = cutOff({ occurrences: [report({ code: 'make_artifact_cut_off', run: { workedLater: true } }), report({ reference: 'RC-5E6F7A8B', code: 'make_artifact_failed', run: { unconfirmed: true } })] });
    expect(await open(problem)).not.toContain('The person’s work');
    cleanup();
    expect(await open({ ...problem, code: 'make_artifact_failed' }, 1)).toContain('The person’s workCouldn’t confirm what was saved');
  });

  it('says one line for a number with no report', async () => {
    params = { number: 'RC-00000000' };
    fetchMock.mockImplementation(() => ok({ error: 'Not found' }, 404));
    render(<OneReportPage />);
    expect(await screen.findByText('We couldn’t find this report. Check the number. It may also have been taken back.')).toBeTruthy();
  });
});
