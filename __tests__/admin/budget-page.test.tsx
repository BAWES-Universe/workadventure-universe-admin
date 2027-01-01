/** @jest-environment jsdom */

import React from 'react';
import { fireEvent, render, screen, waitFor, within, cleanup } from '@testing-library/react';

/** The Budget page: what runs out soon, this month added up, what is left at each paid service, when to warn, and who changed a limit. */

const fetchMock = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));
const replace = jest.fn();
jest.mock('@/app/admin/orbit-frame-context', () => ({ useReplacePage: () => replace }));
jest.mock('@/components/ui/toast', () => ({ useToast: () => ({ addToast: jest.fn() }) }));
jest.mock('next/link', () => ({ __esModule: true, default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));

import BudgetPage from '@/app/admin/ai-providers/costs/page';
import { changeLines } from '@/app/admin/components/budget-change-words';
import type { BudgetReport } from '@/lib/budget/report';
import { noOutlook } from '@/lib/budget/values';
import { readMeterSettings } from '@/lib/meter-values';
import { readServerLimits } from '@/lib/bot-limit-values';

const report = (over: Partial<BudgetReport> = {}): BudgetReport => ({
  running: [
    { item: 'speaking', fix: 'topup', level: 'urgent', days: 2, out: false, percentLeft: 9, remaining: 9_000, unit: 'characters', renewsAt: '2027-01-03T00:00:00.000Z', runsOutAt: null, resetsAt: null, topUpUrl: 'https://elevenlabs.io/app/subscription' },
    { item: 'limit_computers', fix: 'limit', level: 'soon', days: 7, out: false, percentLeft: null, remaining: null, unit: null, renewsAt: null, runsOutAt: '2026-12-29T12:00:00.000Z', resetsAt: '2027-01-01T00:00:00.000Z', topUpUrl: null },
  ],
  month: {
    start: '2026-12-01T00:00:00.000Z',
    end: '2027-01-01T00:00:00.000Z',
    spentMicros: 62_500_000,
    forecastMicros: 88_000_000,
    estimated: true,
    incomplete: false,
    areas: [
      { key: 'chat', micros: 18_400_000, sure: 'Measured', unpriced: 0 },
      { key: 'computers', micros: 22_100_000, sure: 'Measured', unpriced: 0 },
      { key: 'apps', micros: 12_400_000, sure: 'Estimated', unpriced: 0 },
      { key: 'instant', micros: 2_300_000, sure: 'Measured', unpriced: 0 },
      { key: 'speech', micros: 6_200_000, sure: 'Measured', unpriced: 0 },
      { key: 'files', micros: null, sure: 'Unknown', unpriced: 0 },
    ],
  },
  services: [
    { item: 'speaking', state: 'read', unit: 'characters', remaining: 9_000, percentLeft: 9, renewsAt: '2027-01-03T00:00:00.000Z', checkedAt: '2026-12-23T13:05:00.000Z', outlook: { days: 2, out: false, why: null, lasts: null }, ourMicros: null, topUpUrl: 'https://elevenlabs.io/app/subscription' },
    { item: 'chat_ai', state: 'unknown', unit: null, remaining: null, percentLeft: null, renewsAt: null, checkedAt: '2026-12-23T13:05:00.000Z', outlook: noOutlook('unknown'), ourMicros: null, topUpUrl: 'https://platform.deepseek.com/top_up' },
    { item: 'listening', state: 'needs_key', unit: null, remaining: null, percentLeft: null, renewsAt: null, checkedAt: null, outlook: noOutlook('unknown'), ourMicros: null, topUpUrl: 'https://console.soniox.com/' },
    { item: 'apps_service', state: 'counted', unit: null, remaining: null, percentLeft: null, renewsAt: null, checkedAt: null, outlook: noOutlook('unknown'), ourMicros: 14_700_000, topUpUrl: null },
    { item: 'files_service', state: 'after_use', unit: null, remaining: null, percentLeft: null, renewsAt: null, checkedAt: null, outlook: noOutlook('refills'), ourMicros: null, topUpUrl: null },
  ],
  limits: [
    { item: 'limit_computers', used: 22_100_000, counted: 23_300_000, ceiling: 30_000_000, outlook: { days: 7, out: false, why: null, lasts: null }, runsOutAt: '2026-12-29T12:00:00.000Z' },
    { item: 'limit_apps', used: 12_400_000, counted: 12_400_000, ceiling: 20_000_000, outlook: { days: 12, out: false, why: null, lasts: 'resets' }, runsOutAt: null },
    { item: 'limit_speech', used: 31 * 3600, counted: 31 * 3600, ceiling: 80 * 3600, outlook: noOutlook('not_enough'), runsOutAt: null },
  ],
  computers: { heldMicros: 1_200_000, setAsideMicros: 0 },
  speechSeconds: { used: 31 * 3600, ceiling: 80 * 3600 },
  warn: { warnDays: 7, urgentDays: 2 },
  listeningKey: null,
  inChat: true,
  changes: [{ id: 'c1', at: '2026-12-20T18:15:00.000Z', by: 'Khalid', setting: 'meter', before: readMeterSettings({ poolCeilingMicros: 25_000_000 }), after: readMeterSettings({ poolCeilingMicros: 30_000_000 }) }],
  ...over,
});

const ok = (data: unknown) => ({ ok: true, status: 200, json: () => Promise.resolve(data) });

beforeEach(() => {
  fetchMock.mockReset();
  replace.mockReset();
  fetchMock.mockResolvedValue(ok(report()));
});

it('shows what runs out first with the one fix for each, never both', async () => {
  render(<BudgetPage />);
  const speaking = await screen.findByTestId('budget-running-speaking');
  expect(speaking.textContent).toContain('Speaking: about 2 days left');
  expect(speaking.textContent).toContain('Estimated');
  expect(within(speaking).getByRole('link', { name: /Top up/ }).getAttribute('href')).toBe('https://elevenlabs.io/app/subscription');
  expect(within(speaking).queryByRole('link', { name: 'Change this limit' })).toBeNull();
  const computers = screen.getByTestId('budget-running-limit_computers');
  expect(within(computers).getByRole('link', { name: 'Change this limit' }).getAttribute('href')).toBe('/admin/limits/safety#limit-poolCeilingMicros');
  expect(within(computers).queryByRole('link', { name: /Top up/ })).toBeNull();
});

it('adds the month up, marks what was worked out, and opens the matching limit from each row', async () => {
  render(<BudgetPage />);
  expect((await screen.findByTestId('budget-spent')).textContent).toBe('$62.50');
  expect(screen.getByTestId('budget-forecast').textContent).toBe('about $88.00');
  const computers = screen.getByTestId('budget-area-computers');
  expect(computers.textContent).toContain('$22.10of $30.00');
  expect(computers.textContent).toContain('$1.20 more is held for running jobs');
  expect(computers.getAttribute('href')).toBe('/admin/limits/safety#limit-poolCeilingMicros');
  expect(screen.getByTestId('budget-area-speech').textContent).toContain('31 of 80 hours used');
  expect(screen.getByTestId('budget-area-apps').textContent).toContain('On pace to last the month');
  // Nothing priced is unknown, never zero
  expect(screen.getByTestId('budget-area-files').textContent).toContain('Unknown');
  expect(screen.getByTestId('budget-area-files').textContent).not.toContain('$0');
});

it('mentions chat only to someone who gets the chat message', async () => {
  render(<BudgetPage />);
  expect((await screen.findByTestId('budget-warn')).textContent).toContain('On Orbit home and in your Universe chat, and again at 2 days');
  cleanup();
  fetchMock.mockResolvedValue(ok(report({ inChat: false })));
  render(<BudgetPage />);
  const warn = (await screen.findByTestId('budget-warn')).textContent;
  expect(warn).toContain('On Orbit home, and again at 2 days');
  expect(warn).not.toContain('chat');
});

it('says what counts toward the Apps limit when own sign-in fees are in the amount', async () => {
  const limits = report().limits.map((limit) => (limit.item === 'limit_apps' ? { ...limit, used: 600_000, counted: 600_000 } : limit));
  fetchMock.mockResolvedValue(ok(report({ limits })));
  render(<BudgetPage />);
  expect((await screen.findByTestId('budget-area-apps')).textContent).toContain('$12.40$0.60 of $20.00 counted');
});

it('says "Not enough data yet" instead of guessing the month’s end', async () => {
  fetchMock.mockResolvedValue(ok(report({ month: { ...report().month, forecastMicros: null } })));
  render(<BudgetPage />);
  expect((await screen.findByTestId('budget-forecast')).textContent).toContain('Not enough data yet');
});

it('shows what is left at each service, with "Unknown" for what cannot be read', async () => {
  render(<BudgetPage />);
  const services = await screen.findByTestId('budget-services');
  expect(within(services).getByTestId('budget-service-speaking').textContent).toContain('9%of the plan');
  const chat = within(services).getByTestId('budget-service-chat_ai').textContent;
  expect(chat).toContain('Could not be read just now');
  expect(chat).toContain('Unknown');
  expect(chat).not.toContain('$0');
  expect(within(services).getByTestId('budget-service-apps_service').textContent).toContain('$14.70 by our count Estimated');
  expect(within(services).getByTestId('budget-service-files_service').textContent).toContain('Billed after use, so nothing runs out');
});

it('takes the Listening key once, and says when the service turns it down', async () => {
  render(<BudgetPage />);
  fireEvent.click(await screen.findByRole('button', { name: 'Add key' }));
  fireEvent.change(screen.getByLabelText('Organization key'), { target: { value: 'org-key-123456' } });
  fetchMock.mockResolvedValueOnce({ ok: false, status: 400, json: () => Promise.resolve({ error: 'That key was refused. It needs to be an organization key.' }) });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'That key was refused. It needs to be an organization key.');
  const [url, options] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
  expect(url).toBe('/api/admin/budget');
  expect(options.method).toBe('PUT');
});

it('lets the days to warn be changed', async () => {
  render(<BudgetPage />);
  fireEvent.click(await screen.findByText('Before something runs out'));
  expect(screen.getByLabelText('Warn me this many days before')).toHaveProperty('value', '7');
  fireEvent.change(screen.getByLabelText('Warn me this many days before'), { target: { value: '10' } });
  fetchMock.mockResolvedValueOnce(ok(report({ warn: { warnDays: 10, urgentDays: 2 } })));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(screen.getByTestId('budget-warn').textContent).toContain('10 days'));
  expect(JSON.parse(fetchMock.mock.calls[fetchMock.mock.calls.length - 1][1].body)).toEqual({ warnDays: 10, urgentDays: 2 });
});

it('leaves a newer sheet alone when an earlier save finishes late', async () => {
  render(<BudgetPage />);
  fireEvent.click(await screen.findByText('Before something runs out'));
  let finish: (value: unknown) => void = () => {};
  fetchMock.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(fetchMock.mock.calls.some(([, options]) => options?.method === 'PATCH')).toBe(true));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Add key' }));
  fireEvent.change(screen.getByLabelText('Organization key'), { target: { value: 'half typed' } });
  finish(ok(report({ warn: { warnDays: 10, urgentDays: 2 } })));
  await waitFor(() => expect(screen.getByTestId('budget-warn').textContent).toContain('10 days'));
  expect(screen.getByLabelText('Organization key')).toHaveProperty('value', 'half typed');
});

it('keeps a choice that is a word a word in Arabic history', () => {
  const lines = changeLines([{ id: 'a', at: '2026-12-20T00:00:00.000Z', by: null, setting: 'bot-limits', before: readServerLimits({ files: { findable: 30 } }), after: readServerLimits({ files: { findable: 0 } }) }], true);
  expect(lines.map((line) => line.to)).toEqual(['دائمًا']);
});

it.each([false, true])('lists a change too small for the usual words, with more digits (Arabic %s)', (ar) => {
  const view = (value: number) => ({ maxInputBytes: { value, range: { min: 0, max: 524_288_000 }, recommended: null, label: 'Data put into a job', help: '', unit: 'bytes' as const, required: true } });
  const lines = changeLines([{ id: 'a', at: '2026-12-20T00:00:00.000Z', by: null, setting: 'code-job-limits', before: view(10_485_760), after: view(10_485_761) }], ar);
  expect(lines).toHaveLength(1);
  expect(lines[0].from).not.toBe(lines[0].to);
  expect(lines[0].to).toContain('10.000001');
});

it('lists who changed which limit, from what to what', async () => {
  render(<BudgetPage />);
  const changes = await screen.findByTestId('budget-changes');
  expect(changes.textContent).toContain('Computers: monthly budget for everyone: $25 to $30');
  expect(changes.textContent).toContain('Khalid');
});

it('words every kind of limit change the way the Limits page does, and skips a save that changed nothing to see', () => {
  const lines = changeLines([
    { id: 'a', at: '2026-12-20T00:00:00.000Z', by: null, setting: 'bot-limits', before: readServerLimits({}), after: readServerLimits({ fairUsage: { signedIn: 100 } }) },
    { id: 'b', at: '2026-12-19T00:00:00.000Z', by: 'Sara', setting: 'budget-warnings', before: { warnDays: 7, urgentDays: 2 }, after: { warnDays: 9, urgentDays: 2 } },
    { id: 'c', at: '2026-12-18T00:00:00.000Z', by: 'Sara', setting: 'meter', before: readMeterSettings({}), after: readMeterSettings({}) },
  ]);
  expect(lines.map((line) => [line.label, line.to])).toEqual([
    ['Replies for a signed-in person', '100 replies'],
    ['Warn before something runs out', '9 days'],
  ]);
});

it('keeps the old Costs lists behind one row', async () => {
  render(<BudgetPage />);
  await screen.findByTestId('budget-spent');
  expect(screen.queryByTestId('costs-page')).toBeNull();
  fetchMock.mockResolvedValue({ ok: false, status: 500, json: () => Promise.resolve({}) });
  fireEvent.click(screen.getByTestId('budget-detail-row'));
  expect(await screen.findByTestId('costs-page')).toBeTruthy();
  expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/admin/meter-costs?from='))).toBe(true);
});

it('sends someone who is not a super admin away', async () => {
  fetchMock.mockResolvedValue({ ok: false, status: 403, json: () => Promise.resolve({}) });
  render(<BudgetPage />);
  await waitFor(() => expect(replace).toHaveBeenCalledWith('/admin'));
});

it.each(['en-US', 'ar-SA'])('keeps the previous Apps spend visible when new steps cost zero in %s', async (locale) => {
  const language = jest.spyOn(window.navigator, 'language', 'get').mockReturnValue(locale);
  try {
    const limits = report().limits.map((limit) => limit.item === 'limit_apps' ? { ...limit, outlook: noOutlook('free') } : limit);
    fetchMock.mockResolvedValue(ok(report({ limits })));
    render(<BudgetPage />);
    const row = await screen.findByTestId('budget-area-apps');
    expect(row.textContent).toContain(locale === 'ar-SA' ? 'تكلفة استخدام التطبيقات صفر' : 'App use costs 0');
    expect(row.textContent).toContain('$12.40');
    expect(row.getAttribute('href')).toBe('/admin/limits/safety#limit-appUseCeilingMicros');
  } finally {
    language.mockRestore();
  }
});

it('uses Arabic for warnings, history, the sheet and a rejected change, without changing amounts', async () => {
  const language = jest.spyOn(window.navigator, 'language', 'get').mockReturnValue('ar-SA');
  try {
    render(<BudgetPage />);
    const changes = await screen.findByTestId('budget-changes');
    const page = screen.getByTestId('budget-page');
    expect(page.getAttribute('dir')).toBe('rtl');
    expect(page.getAttribute('lang')).toBe('ar-SA');
    expect(changes.textContent).toContain('أجهزة الكمبيوتر: الميزانية الشهرية للجميع');
    expect(changes.textContent).toContain('$25 إلى $30');
    expect(screen.getByTestId('budget-running-speaking').textContent).toContain('بقي نحو يومين');
    expect(screen.getByTestId('budget-forecast').textContent).toBe('نحو $88.00');
    fireEvent.click(screen.getByText('قبل نفاد الرصيد أو بلوغ الحد'));
    const days = screen.getByLabelText('عدد الأيام المتبقية عند التنبيه الثاني');
    expect(days.closest('form')?.dir).toBe('rtl');
    fireEvent.change(days, { target: { value: '9' } });
    expect(fetchMock.mock.calls.some(([, options]) => options?.method === 'PATCH')).toBe(false);
    fetchMock.mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: 'The urgent warning cannot come before the first one.' }) });
    fireEvent.click(screen.getByRole('button', { name: 'حفظ' }));
    expect((await screen.findByRole('alert')).textContent).toBe('لا يمكن أن يسبق التنبيه العاجل التنبيه الأول.');
    expect(JSON.parse(fetchMock.mock.calls[fetchMock.mock.calls.length - 1][1].body)).toEqual({ warnDays: 7, urgentDays: 9 });
  } finally {
    language.mockRestore();
  }
});
