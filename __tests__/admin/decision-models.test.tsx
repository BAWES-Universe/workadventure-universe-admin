/** @jest-environment jsdom */

import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import DecisionJobPage from '@/app/admin/ai-providers/decisions/[job]/page';
import { AddSheet } from '@/app/admin/ai-providers/decisions/add-sheet';
import { DecisionsSection } from '@/app/admin/ai-providers/decisions/section';

/** The section, the add sheet and a job's own page: terms before Add, no amount filled in, and every change asked for by name. */

const fetchMock = jest.fn();
const params = { job: 'voice' };
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));
jest.mock('@/components/ui/toast', () => ({ useToast: () => ({ addToast: jest.fn() }) }));
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }), useParams: () => params, usePathname: () => '/' }));
jest.mock('@/app/admin/orbit-frame-context', () => ({ ...jest.requireActual('@/app/admin/orbit-frame-context'), useReplacePage: () => jest.fn() }));
jest.mock('@/app/admin/admin-bootstrap-context', () => ({ useIsSuperAdmin: () => true }));

const connection = { id: 'conn', company: 'perplexity', model: 'pplx-decider-v1.3', name: 'Decider v1.3', keyLast4: '81fa', image: true };
const revision = (extra: Record<string, unknown>) => ({ providerId: 'conn', model: 'pplx-decider-v1.3', calibration: null, validatedAt: '2026-12-23T08:00:00Z', validation: { passed: true, tests: [], score: { right: 39, total: 40, medianMs: 300, costMicros: 12 } }, ...extra });
const view = (slot: string, extra: Record<string, unknown> = {}) => ({
  slot, live: null, candidate: null, rollbackTo: null, watching: false, revisions: [], events: [],
  spend: { spentMicros: 0, paidRejectRetries: null }, ...extra,
});
const posted = () => fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET').map(([url, init]) => [url, init.method, JSON.parse(init.body)]);
const reply = (data: unknown) => ({ ok: true, status: 200, json: async () => data });

const slots = (extra: Partial<Record<string, Record<string, unknown>>> = {}) => ['discover-check', 'picture-check', 'voice-check'].map((slot) => view(slot, extra[slot]));
const data = (extra: Record<string, unknown> = {}) => ({
  slots: slots(), connections: [connection], today: {}, testMicros: { conn: { 'voice-check': 900, 'discover-check': 700, 'picture-check': 800 } },
  month: { limitMicros: null, spentMicros: 0 }, voicePerMinute: { value: 600, typed: false }, termsChecked: '2026-12-23', ...extra,
});

function answer(screenData: Record<string, unknown>, change: (url: string, body: Record<string, unknown>) => unknown = () => ({ tests: [] })) {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
    !init?.method || init.method === 'GET' ? reply(screenData) : reply(change(url, JSON.parse(String(init.body)))));
}

beforeAll(() => {
  // What the select needs from a browser and jsdom does not have
  window.HTMLElement.prototype.scrollIntoView = jest.fn();
  window.HTMLElement.prototype.hasPointerCapture = jest.fn(() => false);
  window.HTMLElement.prototype.releasePointerCapture = jest.fn();
});

beforeEach(() => {
  fetchMock.mockReset();
  params.job = 'voice';
});

const pick = async (label: string, option: RegExp) => {
  fireEvent.keyDown(screen.getByRole('combobox', { name: label }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name: option }));
};

describe('the Decision models section', () => {
  it('shows the two jobs, what is missing for each, and nothing about a Brick’s own model', async () => {
    const live = { live: revision({ id: 'live' }) };
    answer(data({ slots: slots({ 'discover-check': live, 'voice-check': live }), today: { 'voice-check': 214, 'discover-check': 38 } }));
    render(<DecisionsSection />);
    const pages = await screen.findByTestId('decision-job-community');
    expect(pages.getAttribute('href')).toBe('/admin/ai-providers/decisions/community');
    for (const text of ['Is this page fine to show everyone?', 'Decider v1.3', '38', 'Pictures are not checked. Very long pages, and pages with sound or outside code, wait.', 'Nothing is checked until']) {
      expect(pages.textContent).toContain(text);
    }
    const voice = screen.getByTestId('decision-job-voice');
    expect(voice.textContent).toContain('Is this meant for the Brick?');
    expect(voice.textContent).toContain('214');
    expect(screen.getAllByTestId(/^decision-job-/)).toHaveLength(2);
  });

  it('tells the super admin when the month’s amount no longer covers a voice check', async () => {
    const live = { live: revision({ id: 'live' }) };
    answer(data({ slots: slots({ 'voice-check': live }), month: { limitMicros: 5_000_000, spentMicros: 5_000_000 }, voiceOut: true }));
    render(<DecisionsSection />);
    expect((await screen.findByTestId('decision-job-voice')).textContent).toContain('The month’s amount is used up, so people in a group are asked about every line.');
    expect(screen.getByTestId('decision-job-community').textContent).not.toContain('used up');
  });
});

describe('Add a decision model', () => {
  const models = [{ id: 'pplx-decider-v1.3', name: 'Decider v1.3', inPerM: 0.02, outPerM: 0, image: true }];
  const tests = [
    { job: 'community', slot: 'discover-check', revisionId: 'r1', passed: true, score: { right: 19, total: 20, medianMs: 300, costMicros: 5 }, problem: null },
    { job: 'voice', slot: 'voice-check', revisionId: 'r3', passed: false, score: { right: 30, total: 40, medianMs: 200, costMicros: 5 }, problem: 'wrong_answer' },
  ];

  it('shows the terms first, tests within a typed amount, and uses only what passed', async () => {
    answer(data(), (_url, body) => (body.action === 'models' ? { models } : body.action === 'add' ? { added: true, connectionId: 'conn', tests } : { ok: true }));
    render(<AddSheet open onClose={jest.fn()} onChanged={jest.fn()} screen={data() as never} />);
    expect(screen.queryByTestId('company-terms')).toBeNull();
    expect(screen.queryByLabelText('Key')).toBeNull();
    await pick('Company', /Perplexity/);
    expect(screen.getByTestId('company-terms').textContent).toContain('What Perplexity does with it');

    const go = screen.getByRole('button', { name: 'Add and test' }) as HTMLButtonElement;
    const amount = screen.getByLabelText(/The test may cost up to/) as HTMLInputElement;
    expect(amount.value).toBe('');
    fireEvent.change(screen.getByLabelText('Key'), { target: { value: 'pplx-made-up-key' } });
    await waitFor(() => expect(posted()).toHaveLength(1));
    expect(go.disabled).toBe(true);
    for (const value of ['0', 'ten', '-1']) {
      fireEvent.change(amount, { target: { value } });
      expect(go.disabled).toBe(true);
    }
    fireEvent.change(amount, { target: { value: '0.02' } });
    await waitFor(() => expect(go.disabled).toBe(false));
    fireEvent.click(go);

    const pages = await screen.findByTestId('ready-community');
    expect(posted()[1]).toEqual(['/api/admin/decisions', 'POST', { action: 'add', company: 'perplexity', key: 'pplx-made-up-key', model: 'pplx-decider-v1.3', spendingLimit: '0.02', termsSeen: '2026-12-23' }]);
    expect(pages.textContent).toContain('19 of 20');
    const voice = screen.getByTestId('ready-voice');
    expect(within(voice).queryByRole('button', { name: 'Use' })).toBeNull();
    fireEvent.click(within(pages).getByRole('button', { name: 'Use' }));
    await waitFor(() => expect(posted()).toHaveLength(3));
    expect(posted()[2]).toEqual(['/api/admin/decisions', 'POST', { action: 'use', revisions: [{ slot: 'discover-check', revisionId: 'r1' }] }]);

    const month = within(screen.getByTestId('month-amount')).getByRole('textbox') as HTMLInputElement;
    expect(month.value).toBe('');
    fireEvent.change(month, { target: { value: '3' } });
    fireEvent.click(within(screen.getByTestId('month-amount')).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(posted()[3]).toEqual(['/api/admin/decisions', 'POST', { action: 'month', amount: '3' }]));
  });

  it('says so and keeps the form when the company gave a wrong answer', async () => {
    answer(data(), (_url, body) => (body.action === 'models' ? { models } : { added: false, test: { works: false, right: 1, total: 2, problem: 'wrong_answer', proof: null, costMicros: 1 } }));
    render(<AddSheet open onClose={jest.fn()} onChanged={jest.fn()} screen={data() as never} />);
    await pick('Company', /Perplexity/);
    fireEvent.change(screen.getByLabelText('Key'), { target: { value: 'pplx-made-up-key' } });
    fireEvent.change(screen.getByLabelText(/The test may cost up to/), { target: { value: '0.02' } });
    const go = screen.getByRole('button', { name: 'Add and test' }) as HTMLButtonElement;
    await waitFor(() => expect(go.disabled).toBe(false));
    fireEvent.click(go);
    expect((await screen.findByRole('alert')).textContent).toContain('1');
    expect(screen.queryByTestId('ready-voice')).toBeNull();
    expect((screen.getByLabelText('Key') as HTMLInputElement).value).toBe('pplx-made-up-key');
  });
});

describe('a job’s page', () => {
  it('fills in no amount, and tries only once an amount is typed', async () => {
    answer(data());
    render(<DecisionJobPage />);
    const card = await screen.findByTestId('try-model');
    const amount = within(card).getByLabelText('The test may cost up to (US dollars)') as HTMLInputElement;
    expect(amount.value).toBe('');
    const go = within(card).getByRole('button', { name: 'Try Decider v1.3' }) as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    fireEvent.change(amount, { target: { value: '0.02' } });
    fireEvent.click(go);
    await waitFor(() => expect(posted()).toEqual([['/api/admin/decisions', 'POST', { action: 'try', connectionId: 'conn', jobs: ['voice'], spendingLimit: '0.02' }]]));
  });

  it('shows the standard voice checks a minute and saves another number', async () => {
    answer(data());
    render(<DecisionJobPage />);
    const field = (await screen.findByLabelText(/Voice checks in a minute/)) as HTMLInputElement;
    expect(field.value).toBe('600');
    fireEvent.change(field, { target: { value: '7' } });
    fireEvent.click(within(field.closest('form')!).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(posted()).toEqual([['/api/admin/meter-settings', 'PATCH', { voiceCallsPerMinute: 7 }]]));
  });

  it('uses the model being tried, which for voice never sees real words', async () => {
    answer(data({ slots: slots({ 'voice-check': { live: revision({ id: 'live' }), candidate: revision({ id: 'next' }) } }) }));
    render(<DecisionJobPage />);
    const trying = await screen.findByTestId('trying');
    expect(trying.textContent).toContain('made-up lines only');
    expect(trying.textContent).toContain('39 of 40');
    expect(within(trying).queryByRole('button', { name: 'Also try it on real pages' })).toBeNull();
    fireEvent.click(within(trying).getByRole('button', { name: 'Use Decider v1.3' }));
    await waitFor(() => expect(posted()).toEqual([['/api/admin/decisions', 'POST', { action: 'use', revisions: [{ slot: 'voice-check', revisionId: 'next' }] }]]));
  });

  it('asks a second time before a community pages model may see real pages', async () => {
    params.job = 'community';
    answer(data({ slots: slots({ 'discover-check': { candidate: revision({ id: 'next' }) } }) }));
    render(<DecisionJobPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Also try it on real pages' }));
    expect(await screen.findByText('Try Decider v1.3 on real pages?')).toBeTruthy();
    expect(posted()).toEqual([]);
    fireEvent.click(screen.getAllByRole('button', { name: 'Also try it on real pages' }).pop()!);
    await waitFor(() => expect(posted()).toEqual([
      ['/api/admin/decisions/discover-check', 'POST', { action: 'watch', revisionId: 'next' }],
    ]));
  });

  it('shows the screen in Arabic, right to left', async () => {
    const language = jest.spyOn(window.navigator, 'language', 'get').mockReturnValue('ar-KW');
    answer(data({ slots: slots({ 'voice-check': { live: revision({ id: 'live' }) } }) }));
    render(<DecisionJobPage />);
    const inUse = await screen.findByTestId('in-use');
    expect(inUse.closest('[dir="rtl"]')).toBeTruthy();
    expect(within(inUse).getByText('Decider v1.3').tagName).toBe('BDI');
    language.mockRestore();
  });
});
