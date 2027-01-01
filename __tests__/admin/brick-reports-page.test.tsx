/** @jest-environment jsdom */

import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/** The Brick reports list, one problem and the sheets (pictures "easy to find" 1-4), in the pictures' words. */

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
import { forgetList } from '@/app/admin/brick-reports/list-data';
import { ProblemView } from '@/app/admin/brick-reports/ProblemView';
import type { Inbox, ProblemDetail, ProblemRow } from '@/lib/brick-reports';
import { reportHeadline } from '@/lib/report-words';

const today = new Date().toISOString();
const row = (over: Partial<ProblemRow> = {}): ProblemRow => ({
  id: 'p1',
  code: 'page_read_failed',
  failure: 'failed',
  kind: 'problem',
  area: 'pages',
  operation: 'read_page',
  operationKey: 'read_page',
  appName: null,
  title: 'Pages · page_read_failed',
  state: 'new',
  tab: 'new',
  level: 'high',
  rulesLevel: 'high',
  levelByHand: false,
  levelBy: null,
  why: 'three',
  facts: [],
  times: 6,
  bricks: 4,
  people: 4,
  peopleThisWeek: 4,
  stoppedPeople: 4,
  slowedPeople: 0,
  stoppedReports: 5,
  stoppedWork: true,
  cameBack: false,
  rising: false,
  sinceClosed: null,
  events: 0,
  retried: 4,
  ownKeys: 1,
  knownKeys: 6,
  version: 'v0.5.9',
  firstVersion: 'v0.5.9',
  startedInNewest: false,
  issue: null,
  release: null,
  fixKind: null,
  live: false,
  done: null,
  onIt: null,
  closedAt: null,
  closedBy: null,
  into: null,
  stateAt: '2026-11-26T09:00:00.000Z',
  firstSeenAt: '2026-11-19T08:00:00.000Z',
  lastSeenAt: today,
  ...over,
});

const inbox = (problems: ProblemRow[] = [row()]): Inbox => ({
  counts: { new: problems.filter((p) => p.tab === 'new').length, working: problems.filter((p) => p.tab === 'working').length, closed: problems.filter((p) => p.tab === 'closed').length },
  problems,
  versions: { game: 'v0.5.10', orbit: 'v0.5.10' },
});

const ok = (body: unknown, status = 200) => Promise.resolve({ ok: status < 400, status, json: async () => body });

beforeEach(() => {
  fetchMock.mockReset();
  replace.mockReset();
  push.mockReset();
  params = { id: 'p1' };
  window.sessionStorage.clear();
  forgetList();
});

const report = (over: Partial<ProblemDetail['occurrences'][number]> = {}): ProblemDetail['occurrences'][number] => ({
  reference: 'RC-1A2B3C4D',
  hour: '2026-11-26T08',
  code: 'page_read_failed',
  operation: 'read_page',
  failure: 'failed',
  stopped: true,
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

const rowTitles = () => screen.getAllByTestId('brick-reports-row').map((one) => within(one).getByRole('link').textContent);

describe('the list', () => {
  it('shows the tabs with their counts and the problems by level, the lower ones folded away', async () => {
    fetchMock.mockImplementation(() =>
      ok(
        inbox([
          row(),
          row({ id: 'p2', operation: 'app', operationKey: 'app:gmail', appName: 'Gmail', area: 'apps', code: 'app_signed_out', level: 'medium', stoppedPeople: 2, startedInNewest: true, firstVersion: 'v0.5.10', times: 2, people: 2 }),
          row({ id: 'p3', code: null, title: 'Failed: Chat', area: 'chat', level: 'low', stoppedWork: false, stoppedReports: 0 }),
          row({ id: 'p4', code: null, title: 'Idea: Map', area: 'map', kind: 'idea', level: null, rulesLevel: null }),
          row({ id: 'p5', tab: 'working', state: 'working' }),
        ]),
      ),
    );
    render(<BrickReportsPage />);
    expect(await screen.findAllByTestId('brick-reports-row')).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/brick-reports');
    expect(screen.getByTestId('brick-reports-tab-new').textContent).toBe('New 4');
    expect(screen.getByTestId('brick-reports-tab-working').textContent).toBe('Working on 1');
    expect(screen.getByTestId('brick-reports-tab-closed').textContent).toBe('Closed 0');
    expect(rowTitles()).toEqual(['Page couldn’t be read', 'Gmail needs a new sign-in']);
    const [first, second] = screen.getAllByTestId('brick-reports-row');
    expect(within(first).getByRole('link').getAttribute('href')).toBe('/admin/brick-reports/p1');
    expect(first.textContent).toContain('todayPages · Stopped work6 reports · 4 people');
    expect(second.textContent).toContain('Apps · Stopped work · First reported in v0.5.10');
    fireEvent.click(within(screen.getByTestId('brick-reports-group-low')).getByRole('button'));
    fireEvent.click(within(screen.getByTestId('brick-reports-group-idea')).getByRole('button'));
    expect(rowTitles()).toEqual(['Page couldn’t be read', 'Gmail needs a new sign-in', 'Failed: Chat', 'Idea: Map']);
  });

  it('marks what changed and what can’t wait on the row', async () => {
    fetchMock.mockImplementation(() =>
      ok(
        inbox([
          row({ cameBack: true, sinceClosed: { reports: 3, people: 1, peopleThen: 4, peopleSince: 2 } }),
          row({ id: 'p2', rising: true, stoppedPeople: 3 }),
          row({ id: 'p3', code: 'make_artifact_unconfirmed', operation: 'make_artifact', facts: ['unsaved'], why: 'fact', stoppedPeople: 1 }),
        ]),
      ),
    );
    render(<BrickReportsPage />);
    const rows = await screen.findAllByTestId('brick-reports-row');
    expect(rows[0].textContent).toContain('Problem returned3 reports · 2 people since the fix');
    expect(rows[1].textContent).toContain('Rising');
    expect(rows[2].textContent).toContain('Making a page: save not confirmed');
    expect(rows[2].textContent).toContain('Needs checking');
  });

  it('says who is on it and what waits for a release', async () => {
    fetchMock.mockImplementation(() =>
      ok(
        inbox([
          row({ tab: 'working', state: 'working', onIt: { you: true, name: 'Boss', since: today } }),
          row({ id: 'p2', tab: 'working', state: 'fixed', fixKind: 'game', release: 'v0.5.11', level: 'medium', times: 5 }),
        ]),
      ),
    );
    render(<BrickReportsPage />);
    fireEvent.click(await screen.findByTestId('brick-reports-tab-working'));
    const rows = screen.getAllByTestId('brick-reports-row');
    expect(rows[0].textContent).toContain('You, since today · Pages · Stopped work');
    expect(rows[1].textContent).toContain('Fix ready · waiting for game v0.5.115 reports · owners who reported it are told when it’s live');
  });

  it('says why each closed one was closed, and Undo takes one back out of the other', async () => {
    const closed = (over: Partial<ProblemRow>) => row({ tab: 'closed', closedAt: today, closedBy: { you: true, name: 'Boss' }, ...over });
    const rows = [
      closed({ id: 'c1', state: 'fixed', fixKind: 'game', release: 'v0.5.10', live: true, times: 8, sinceClosed: { reports: 0, people: 0, peopleThen: 4, peopleSince: 0 } }),
      closed({ id: 'c2', state: 'fixed', fixKind: 'setting', times: 3 }),
      closed({ id: 'c3', state: 'ignored', sinceClosed: { reports: 1, people: 1, peopleThen: 1, peopleSince: 1 } }),
      closed({ id: 'c4', state: 'same_as', times: 2, into: { id: 'p9', code: 'stale_job', failure: 'failed', operation: 'use_computer', area: 'computer', appName: null, title: '' } }),
      closed({ id: 'c5', state: 'not_planned', kind: 'idea', sinceClosed: { reports: 2, people: 2, peopleThen: 5, peopleSince: 2 } }),
      closed({ id: 'c6', state: 'quiet', closedBy: null, times: 1 }),
    ];
    fetchMock.mockImplementation((_url: string, init?: { method?: string }) => (init?.method === 'PATCH' ? ok({ state: 'new' }) : ok(inbox(rows))));
    render(<BrickReportsPage />);
    fireEvent.click(await screen.findByTestId('brick-reports-tab-closed'));
    const text = screen.getAllByTestId('brick-reports-row').map((one) => one.textContent).join('\n');
    expect(text).toContain('Fixed in game v0.5.10 · you8 reports · none since the fix');
    expect(text).toContain('Fixed by a setting · you3 reports · none since');
    expect(text).toContain('Ignored until it gets worse · you1 person then · 1 more since');
    expect(text).toContain('Same as Computer returned an earlier job · you2 reports moved there · Undo');
    expect(text).toContain('Not planned · you5 people asked · 2 more since');
    expect(text).toContain('No longer reported · closed by itself1 report · quiet for 30 days');
    await act(async () => {
      fireEvent.click(screen.getByTestId('brick-reports-undo'));
    });
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/brick-reports/c4', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ state: 'new' }) }));
  });

  it('shows only some: a part and how many it would leave, with Clear all', async () => {
    fetchMock.mockImplementation(() => ok(inbox([row(), row({ id: 'p2', area: 'apps', title: 'x', appName: 'Gmail', code: 'app_signed_out', operation: 'app' })])));
    render(<BrickReportsPage />);
    await screen.findAllByTestId('brick-reports-row');
    fireEvent.click(screen.getAllByTestId('brick-reports-filter')[0]);
    fireEvent.click(await screen.findByTestId('filter-part-apps'));
    expect(screen.getByTestId('filter-show').textContent).toBe('Show 1');
    fireEvent.click(screen.getByTestId('filter-show'));
    expect(rowTitles()).toEqual(['Gmail needs a new sign-in']);
    expect(screen.getAllByTestId('brick-reports-filter')[0].textContent).toBe('Apps');
    fireEvent.click(screen.getByTestId('brick-reports-clear'));
    expect(rowTitles()).toHaveLength(2);
  });

  it('searches every tab, and says which tab each one is in', async () => {
    fetchMock.mockImplementation(() =>
      ok(inbox([row(), row({ id: 'p2', tab: 'closed', state: 'fixed', fixKind: 'game', release: 'v0.5.10', closedAt: today }), row({ id: 'p3', code: 'stale_job', operation: 'use_computer', operationKey: 'use_computer', title: 'use_computer · stale_job', area: 'computer' })])),
    );
    render(<BrickReportsPage />);
    await screen.findAllByTestId('brick-reports-row');
    fireEvent.change(screen.getByTestId('brick-reports-search'), { target: { value: 'page read' } });
    expect(screen.getByTestId('brick-reports-found').textContent).toBe('2 found, in every tab');
    const rows = screen.getAllByTestId('brick-reports-row').map((one) => one.textContent);
    expect(rows.join()).toContain('New · Pages · Stopped work');
    expect(rows.join()).toContain('Closed · Fixed in game v0.5.10');
    expect(screen.queryByTestId('brick-reports-tab-new')).toBeNull();
  });

  it('comes back as it was: the same tab, without starting over', async () => {
    fetchMock.mockImplementation(() => ok(inbox([row({ tab: 'working', state: 'working' })])));
    const first = render(<BrickReportsPage />);
    await screen.findByTestId('brick-reports-tab-working');
    fireEvent.click(screen.getByTestId('brick-reports-tab-working'));
    first.unmount();
    render(<BrickReportsPage />);
    // What was read is shown at once, then read again
    expect(screen.getByTestId('brick-reports-tab-working').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getAllByTestId('brick-reports-row')).toHaveLength(1);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it('an empty tab says so', async () => {
    fetchMock.mockImplementation(() => ok(inbox([])));
    render(<BrickReportsPage />);
    expect((await screen.findByTestId('brick-reports-empty')).textContent).toContain('No new reports.');
  });

  it('someone who is not a super admin is sent back to Orbit', async () => {
    fetchMock.mockImplementation(() => ok({ error: 'no' }, 403));
    render(<BrickReportsPage />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/admin'));
  });
});

describe('opening a report by its number', () => {
  const type = async (number: string) => {
    const box = await screen.findByTestId('brick-reports-search');
    fireEvent.change(box, { target: { value: number } });
    await act(async () => {
      fireEvent.submit(box.closest('form')!);
    });
  };

  it('goes to the report it finds, typed or pasted', async () => {
    fetchMock.mockImplementation((url: string) => ok(url.includes('/report/') ? { report: report() } : inbox([])));
    render(<BrickReportsPage />);
    await type(' #1a2b3c4d ');
    await waitFor(() => expect(push).toHaveBeenCalledWith('/admin/brick-reports/report/RC-1A2B3C4D'));
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/brick-reports/report/%231a2b3c4d');
    push.mockClear();
    await act(async () => {
      fireEvent.paste(screen.getByTestId('brick-reports-search'), { clipboardData: { getData: () => 'RC-1A2B3C4D' } });
    });
    await waitFor(() => expect(push).toHaveBeenCalledWith('/admin/brick-reports/report/RC-1A2B3C4D'));
  });

  it('says one line for a number with no report, and keeps the list', async () => {
    fetchMock.mockImplementation((url: string) => (url.includes('/report/') ? ok({ error: 'Not found' }, 404) : ok(inbox([]))));
    render(<BrickReportsPage />);
    await type('RC-00000000');
    expect((await screen.findByRole('alert')).textContent).toBe('We couldn’t find this report. Check the number. It may also have been taken back.');
    expect(screen.getByTestId('brick-reports-empty')).toBeTruthy();
    expect(push).not.toHaveBeenCalled();
  });
});

const detail = (over: Partial<ProblemDetail> = {}): ProblemDetail => ({
  ...row(),
  occurrences: [report()],
  withWords: 6,
  suggestion: null,
  versions: { game: 'v0.5.10', orbit: 'v0.5.10' },
  ...over,
});

/** The problem page, with a server that keeps what was sent to it. */
function serve(over: Partial<ProblemDetail> = {}, patch: (body: Record<string, unknown>) => Partial<ProblemDetail> | number = () => ({})) {
  let now = detail(over);
  fetchMock.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
    if (url === '/api/admin/brick-reports') return ok(inbox([now, row({ id: 'p7', code: 'stale_job', operation: 'use_computer', area: 'computer' })]));
    if (init?.method === 'PATCH') {
      const answer = patch(JSON.parse(init.body ?? '{}'));
      if (typeof answer === 'number') return ok({ error: 'moved' }, answer);
      now = { ...now, ...answer };
      return ok({});
    }
    return ok(now);
  });
}
const sent = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([, init]) => JSON.parse(init.body));
const press = async (testid: string) => {
  const target = await screen.findByTestId(testid);
  await act(async () => {
    fireEvent.click(target);
  });
};

describe('one problem', () => {
  it('says why it is urgent, and keeps samples, event IDs and times out of issue drafts', async () => {
    fetchMock.mockImplementation(() => ok({ ...detail({ times: 6 }), sample: ['private sample'] }));
    render(<BrickReportPage />);
    expect(await screen.findByText('Page couldn’t be read')).toBeTruthy();
    const level = screen.getByTestId('brick-report-level').textContent;
    expect(level).toContain('High');
    expect(level).toContain('It stopped the work in 5 of 6 reports');
    expect(level).toContain('It stopped 4 people in the last 7 days');
    expect(level).toContain('3 people or more make it High');
    expect(screen.getByTestId('brick-report-row').getAttribute('href')).toBe('/admin/brick-reports/report/RC-1A2B3C4D');
    expect(screen.queryByText('private sample')).toBeNull();
    fireEvent.click(screen.getByTestId('brick-report-preview-trigger'));
    const preview = screen.getByTestId('brick-report-preview');
    expect(preview.textContent).toContain('page_read_failed');
    expect(preview.textContent).not.toMatch(/private|08:00|00000000/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a level set by hand says what the rules would, and goes back', async () => {
    serve({ level: 'high', rulesLevel: 'medium', why: 'stopped' }, (body) => ({ level: (body.level as 'low' | null) ?? 'medium', levelByHand: body.level !== null, levelBy: body.level ? { you: true, name: 'Boss' } : null }));
    render(<BrickReportPage />);
    await press('brick-report-change-level');
    await press('level-low');
    await waitFor(() => expect(screen.getByTestId('brick-report-level').textContent).toContain('Low, set by you'));
    expect(screen.getByTestId('brick-report-level').textContent).toContain('By the rules it would be Medium');
    await press('brick-report-automatic');
    await waitFor(() => expect(screen.queryByTestId('brick-report-automatic')).toBeNull());
    expect(sent()).toEqual([{ level: 'low' }, { level: null }]);
  });

  it('closes five ways, and can be opened again', async () => {
    serve({}, (body) => (body.state === 'new' ? { state: 'new', tab: 'new', closedAt: null } : { state: body.state as ProblemRow['state'], tab: 'closed', closedAt: today, closedBy: { you: true, name: 'Boss' } }));
    render(<BrickReportPage />);
    await press('brick-report-close');
    for (const text of ['Fixed', 'Ignore until it gets worse', 'Not planned', 'Not a problem', 'Same as another', 'It works as meant. It stays closed, and new reports are counted.']) expect(screen.getByText(text)).toBeTruthy();
    await press('close-ignored');
    await waitFor(() => expect(screen.getByTestId('brick-report-closed').textContent).toContain('Ignored until it gets worse · you'));
    expect(screen.queryByTestId('brick-report-close')).toBeNull();
    expect(screen.queryByTestId('brick-report-level')).toBeNull();
    await press('brick-report-reopen');
    await waitFor(() => expect(screen.queryByTestId('brick-report-closed')).toBeNull());
    expect(sent()).toEqual([{ state: 'ignored' }, { state: 'new' }]);
  });

  it('asks what fixed it: the next release first, and says when the owners are told', async () => {
    serve({}, () => ({ state: 'fixed', tab: 'working', fixKind: 'game', release: 'v0.5.11' }));
    render(<BrickReportPage />);
    await press('brick-report-close');
    await press('close-fixed');
    expect((await screen.findByTestId('fix-game-next')).textContent).toBe('v0.5.11, next');
    expect(screen.getByTestId('fix-orbit-live').textContent).toBe('v0.5.10, live');
    expect(screen.getByTestId('fix-then').textContent).toBe('It waits under Working on until game v0.5.11 is live. Then each owner whose own chat sent a report is told, once.');
    fireEvent.click(screen.getByTestId('fix-game-live'));
    expect(screen.getByTestId('fix-then').textContent).toBe('game v0.5.10 is live. Each owner whose own chat sent a report is told, once.');
    fireEvent.click(screen.getByTestId('fix-game-other'));
    expect((screen.getByTestId('fix-mark') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId('fix-typed'), { target: { value: '0.6.0' } });
    fireEvent.click(screen.getByTestId('fix-game-next'));
    fireEvent.change(screen.getByTestId('fix-done'), { target: { value: ' Longer replies ' } });
    await press('fix-mark');
    expect(sent()).toEqual([{ state: 'fixed', by: 'game', release: 'v0.5.11', done: 'Longer replies', since: '2026-11-26T09:00:00.000Z' }]);
    expect((await screen.findByTestId('brick-report-waiting')).textContent).toContain('Fix ready · waiting for game v0.5.11');
  });

  it('a setting needs no version', async () => {
    serve();
    render(<BrickReportPage />);
    await press('brick-report-close');
    await press('close-fixed');
    await press('fix-setting');
    await press('fix-mark');
    expect(sent()).toEqual([{ state: 'fixed', by: 'setting', since: '2026-11-26T09:00:00.000Z' }]);
  });

  it('moves it into another problem, picked from the open ones', async () => {
    serve();
    render(<BrickReportPage />);
    await press('brick-report-close');
    await press('close-same_as');
    await press('same-as-option');
    expect(sent()).toEqual([{ state: 'same_as', other: 'p7' }]);
  });

  it('asks whether two look the same, and keeps the answer either way', async () => {
    serve({ suggestion: { id: 'p8', code: null, failure: 'failed', operation: 'read_page', area: 'pages', appName: null, title: 'Failed: Pages', times: 2 } });
    render(<BrickReportPage />);
    const card = await screen.findByTestId('brick-report-suggestion');
    expect(card.textContent).toContain('Looks like the same problem');
    expect(card.textContent).toContain('2 reports. The same step, and that one doesn’t say why.');
    await press('brick-report-not-same');
    await press('brick-report-group');
    expect(sent()).toEqual([{ pair: 'p8', same: false }, { pair: 'p8', same: true }]);
  });

  it('follows into the problem it was moved to', async () => {
    fetchMock.mockImplementation(() => ok(detail({ id: 'p9' })));
    render(<BrickReportPage />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/admin/brick-reports/p9'));
  });

  it('offers no public issue where something private was shown, or done without a yes', async () => {
    serve({ facts: ['private'], why: 'fact' });
    render(<BrickReportPage />);
    expect((await screen.findByTestId('brick-report-level')).textContent).toContain('One such report makes it High');
    expect(screen.queryByTestId('brick-report-preview-trigger')).toBeNull();
    expect(screen.getByTestId('brick-report-close')).toBeTruthy();
  });

  it('keeps an identifying headline for an earlier report, which needs no issue to be worked on or closed', async () => {
    serve({ code: null, operation: 'none', title: 'Pages: something failed' }, (body) => ({ state: body.state as ProblemRow['state'], tab: body.state === 'working' ? 'working' : 'closed' }));
    render(<BrickReportPage />);
    expect((await screen.findByRole('heading', { level: 2 })).textContent).toBe('Pages: something failed');
    expect(screen.getByText('Earlier report')).toBeTruthy();
    expect(screen.queryByTestId('brick-report-preview-trigger')).toBeNull();
    await press('brick-report-earlier-working');
    await press('brick-report-close');
    await press('close-fixed');
    await press('fix-mark');
    expect(sent()).toEqual([{ state: 'working' }, { state: 'fixed', since: '2026-11-26T09:00:00.000Z' }]);
  });

  it('says the other problems could not be read when grouping, and reads them again on Try again', async () => {
    let broken = true;
    fetchMock.mockImplementation((url: string) => {
      if (url !== '/api/admin/brick-reports') return ok(detail());
      return broken ? ok({}, 500) : ok({ problems: [row({ id: 'p2', title: 'Another one' })], versions: { game: null, orbit: null } });
    });
    render(<BrickReportPage />);
    await press('brick-report-close');
    await press('close-same_as');
    expect((await screen.findByRole('alert')).textContent).toContain('We couldn’t load Brick reports.');
    broken = false;
    await act(async () => {
      fireEvent.click(screen.getByText('Try again'));
    });
    expect(await screen.findByTestId('same-as-option')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('reads in Arabic, with counts in Arabic digits and versions as they are', async () => {
    const language = jest.spyOn(window.navigator, 'language', 'get').mockReturnValue('ar-KW');
    fetchMock.mockImplementation(() => ok(detail({ code: null, operation: 'open_file', operationKey: 'open_file', area: 'files', title: 'Failed: Files', times: 12, stoppedReports: 12 })));
    render(<BrickReportPage />);
    expect((await screen.findByRole('heading', { level: 2 })).textContent).toBe('فتح ملف: فشل');
    const text = screen.getByTestId('brick-report-page').textContent;
    expect(text).toContain('١٢ بلاغًا');
    expect(text).toContain('الملفات · مشكلة');
    expect(text).toContain('٣ أشخاص أو أكثر يجعلونها عالية');
    language.mockRestore();
  });

  it('a move refused because it moved on reloads it and says so, and the next try carries what is there now', async () => {
    let stateAt = '2026-11-26T09:00:00.000Z';
    fetchMock.mockImplementation((_url: string, init?: { method?: string; body?: string }) => {
      if (init?.method !== 'PATCH') return ok(detail({ stateAt }));
      return JSON.parse(init.body ?? '{}').since === stateAt ? ok({}) : ok({ error: 'moved' }, 409);
    });
    render(<BrickReportPage />);
    await press('brick-report-close');
    // Another operator moved it since
    stateAt = '2026-11-27T09:00:00.000Z';
    await press('close-fixed');
    await press('fix-mark');
    expect(await screen.findByRole('alert')).toBeTruthy();
    await press('brick-report-close');
    await press('close-fixed');
    await press('fix-mark');
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(sent().at(-1)).toMatchObject({ since: stateAt });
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

  it('keeps the address of an issue it could not link when it follows into the problem the report moved to', async () => {
    const issue = 'https://github.com/BAWES-Universe/workadventure-universe/issues/99999999';
    let moved = false;
    fetchMock.mockImplementation((url: string) => {
      if (url.endsWith('/issue')) {
        moved = true;
        return ok({ error: 'moved', issue }, 409);
      }
      return ok(detail(moved ? { id: 'p9' } : {}));
    });
    const page = render(<BrickReportPage />);
    await press('brick-report-preview-trigger');
    await press('brick-report-create');
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/admin/brick-reports/p9'));
    params = { id: 'p9' };
    page.rerender(<BrickReportPage />);
    expect((await screen.findByText('Open the issue')).getAttribute('href')).toBe(issue);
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

  it('links an issue made by hand, and it is worked on', async () => {
    const issue = 'https://github.com/BAWES-Universe/workadventure-universe/issues/99999999';
    let state: ProblemRow['state'] = 'new';
    fetchMock.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
      if (url.endsWith('/issue')) return ok({ error: 'no_github' }, 409);
      if (init?.method === 'PATCH') {
        state = 'working';
        return ok({ state });
      }
      return ok(detail({ state }));
    });
    render(<BrickReportPage />);
    await press('brick-report-preview-trigger');
    await press('brick-report-create');
    fireEvent.change(await screen.findByLabelText('Issue link'), { target: { value: issue } });
    await act(async () => {
      fireEvent.click(screen.getByText('Verify and link'));
    });
    await waitFor(() => expect(screen.getByText('Working on')).toBeTruthy());
    expect(sent()).toEqual([{ state: 'working', issue }]);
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
      report({ operation: 'make_artifact',  code: 'make_artifact_cut_off', reference: 'RC-1A2B3C4D', model: 'model-a', ownKey: false, retried: true, version: 'v0.5.9', reply: { used: 8192, limit: 8192, thinking: 5900, by: 'universe' }, run: { ms: 41200, firstMs: 2300, before: ['read_page'] } }),
      report({ operation: 'make_artifact',  code: 'make_artifact_cut_off', reference: 'RC-5E6F7A8B', model: 'model-a', ownKey: false, retried: true, version: 'v0.5.9', reply: { used: 8192, limit: 8192, thinking: 6000 } }),
      report({ operation: 'make_artifact',  code: 'make_artifact_cut_off', reference: 'RC-9C0D1E2F', ownKey: true, retried: false, version: 'v0.5.8', reply: { used: 4000, limit: 4000 }, ai: { type: 'openai', custom: true } }),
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

  it('counts a report grouped in for another reason as not reaching the limit, and says so on its own page', async () => {
    const mixed = cutOff();
    mixed.occurrences[1] = report({ operation: 'make_artifact', code: 'make_artifact_failed', reference: 'RC-5E6F7A8B' });
    fetchMock.mockImplementation(() => ok(mixed));
    render(<BrickReportPage />);
    expect((await screen.findByTestId('brick-report-share')).textContent).toContain('Reached the longest reply2 of 3');
    cleanup();
    params = { number: 'RC-5E6F7A8B' };
    fetchMock.mockImplementation(() => ok({ problem: mixed, report: mixed.occurrences[1] }));
    render(<OneReportPage />);
    const text = (await screen.findByTestId('brick-report-one')).textContent ?? '';
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe(reportHeadline({ code: 'make_artifact_failed', tool: 'make_artifact', failure: 'cut_off', area: 'pages' }));
    expect(text).not.toContain('cut off');
    expect(text).not.toContain('longest length allowed');
    expect(text).not.toContain('Length limit');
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
    const problem = cutOff({ occurrences: [report({ operation: 'make_artifact', code: 'make_artifact_cut_off', run: { workedLater: true } }), report({ operation: 'make_artifact', reference: 'RC-5E6F7A8B', code: 'make_artifact_failed', run: { unconfirmed: true } })] });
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

describe('answers that arrive late, and a report’s own facts', () => {
  const held = () => {
    let answer!: (body: unknown) => void;
    const response = new Promise((resolve) => (answer = (body) => resolve({ ok: true, status: 200, json: async () => body })));
    return { response, answer };
  };

  it('does not move the operator off the problem they chose when an earlier one answers late', async () => {
    const slow = held();
    fetchMock.mockImplementation(() => slow.response);
    const follow = jest.fn();
    const view = render(<ProblemView id="p1" onGrouped={follow} />);
    await act(async () => {});
    view.unmount();
    await act(async () => slow.answer(detail({ id: 'p9' })));
    expect(follow).not.toHaveBeenCalled();
  });

  it('reads the open problem again after an Undo beside it', async () => {
    let times = 6;
    fetchMock.mockImplementation(() => ok(detail({ times })));
    const view = render(<ProblemView id="p1" />);
    await screen.findByTestId('brick-report-page');
    const before = fetchMock.mock.calls.length;
    times = 9;
    await act(async () => view.rerender(<ProblemView id="p1" undone={1} />));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBe(before + 1));
  });

  it('opens only the number asked last, whichever lookup answers first', async () => {
    const first = held();
    const second = held();
    fetchMock.mockImplementation((url: string) => (url.includes('11111111') ? first.response : url.includes('22222222') ? second.response : ok(inbox([]))));
    render(<BrickReportsPage />);
    const box = await screen.findByTestId('brick-reports-search');
    for (const number of ['RC-11111111', 'RC-22222222']) {
      fireEvent.change(box, { target: { value: number } });
      await act(async () => {
        fireEvent.submit(box.closest('form')!);
      });
    }
    await act(async () => second.answer({ report: report({ reference: 'RC-22222222' }) }));
    await act(async () => first.answer({ report: report({ reference: 'RC-11111111' }) }));
    expect(push.mock.calls).toEqual([['/admin/brick-reports/report/RC-22222222']]);
  });

  it('shows one report’s own effect, step and stop, not those of the problem it was grouped into', async () => {
    params = { number: 'RC-1A2B3C4D' };
    const one = report({ code: null, operation: 'make_artifact', failure: 'timed_out', stopped: false });
    fetchMock.mockImplementation(() => ok({ problem: detail({ code: null, operation: 'make_artifact', failure: 'failed', stoppedWork: true, occurrences: [one] }), report: one }));
    render(<OneReportPage />);
    const text = (await screen.findByTestId('brick-report-one')).textContent ?? '';
    expect(text).toContain('Work continued');
    expect(text).not.toContain('Stopped work');
    expect(screen.getByTestId('brick-report-technical').textContent).toContain('Timed out');
  });
});
