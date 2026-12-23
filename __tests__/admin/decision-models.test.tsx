/** @jest-environment jsdom */

import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import DecisionJobPage from '@/app/admin/ai-providers/decisions/[slot]/page';
import { AddSheet } from '@/app/admin/ai-providers/decisions/add-sheet';

/** The add sheet and a job's own page: terms before Add, no amount or limit filled in, and every change asked for by name. */

const fetchMock = jest.fn();
const params = { slot: 'voice-check' };
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));
jest.mock('@/components/ui/toast', () => ({ useToast: () => ({ addToast: jest.fn() }) }));
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }), useParams: () => params, usePathname: () => '/' }));
jest.mock('@/app/admin/orbit-frame-context', () => ({ ...jest.requireActual('@/app/admin/orbit-frame-context'), useReplacePage: () => jest.fn() }));
jest.mock('@/app/admin/admin-bootstrap-context', () => ({ useIsSuperAdmin: () => true }));

const connection = { id: 'conn', company: 'perplexity', model: 'pplx-decider-v1.3', name: 'Decider v1.3', keyLast4: '81fa', image: true };
const revision = (extra: Record<string, unknown>) => ({ providerId: 'conn', model: 'pplx-decider-v1.3', calibration: null, validatedAt: '2026-12-23T08:00:00Z', validation: { passed: true, tests: [], score: { right: 39, total: 40, medianMs: 300, costMicros: 12 } }, ...extra });
const view = (extra: Record<string, unknown> = {}) => ({
  slot: params.slot, live: null, candidate: null, rollbackTo: null, watching: false, revisions: [], events: [],
  spend: { budgetMicros: null, spentMicros: 0, paidRejectRetries: null }, ...extra,
});
const posted = () => fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET').map(([url, init]) => [url, init.method, JSON.parse(init.body)]);

const reply = (data: unknown) => ({ ok: true, status: 200, json: async () => data });

function answer(slot: Record<string, unknown>, extra: (url: string, body: Record<string, unknown>) => unknown = () => ({})) {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (!init?.method || init.method === 'GET') {
      return reply({
        slots: [slot], connections: [connection], today: {}, testMicros: { conn: { 'voice-check': 900, 'discover-check': 700, 'picture-check': 800 } },
        voiceLimits: { perMinute: null, perDay: null }, termsChecked: '2026-12-23',
      });
    }
    return reply(extra(url, JSON.parse(String(init.body))));
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  params.slot = 'voice-check';
});

describe('Add a decision model', () => {
  const models = [{ id: 'pplx-decider-v1.3', name: 'Decider v1.3', inPerM: 0.02, outPerM: 0, image: true }];

  it('shows the company’s terms, tests with made-up lines and adds only after that', async () => {
    const onAdded = jest.fn();
    answer(view(), (_url, body) => (body.action === 'models' ? { models } : body.action === 'test' ? { works: true, right: 2, total: 2, problem: 'none', proof: 'proof-1' } : { id: 'conn' }));
    render(<AddSheet open onClose={jest.fn()} onAdded={onAdded} termsChecked="2026-12-23" />);
    const companies = screen.getAllByRole('radio').map((node) => node.textContent ?? '');
    expect(companies.map((text) => ['Celeris', 'DeepSeek', 'OpenRouter', 'Perplexity', 'TypeSafe', 'Your own server'].find((name) => text.startsWith(name)))).toEqual(['Celeris', 'DeepSeek', 'OpenRouter', 'Perplexity', 'TypeSafe', 'Your own server']);
    expect(screen.queryByText('Recommended')).toBeNull();
    expect(screen.queryByTestId('company-terms')).toBeNull();

    fireEvent.click(screen.getByRole('radio', { name: /Perplexity/ }));
    expect(screen.getByTestId('company-terms').textContent).toContain('What Perplexity does with it');
    const add = screen.getByRole('button', { name: 'Add' }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Key'), { target: { value: 'pplx-made-up-key' } });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Test' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Test' }));
    await screen.findByText('It works. Both made-up lines were right.');
    fireEvent.click(add);
    await waitFor(() => expect(onAdded).toHaveBeenCalled());
    expect(posted().pop()).toEqual(['/api/admin/decisions/connections', 'POST', { action: 'add', company: 'perplexity', key: 'pplx-made-up-key', model: 'pplx-decider-v1.3', proof: 'proof-1' }]);
  });

  it('forgets a passed test as soon as anything changes', async () => {
    answer(view(), (_url, body) => (body.action === 'models' ? { models } : { works: true, right: 2, total: 2, problem: 'none', proof: 'proof-1' }));
    render(<AddSheet open onClose={jest.fn()} onAdded={jest.fn()} termsChecked="2026-12-23" />);
    fireEvent.click(screen.getByRole('radio', { name: /Perplexity/ }));
    fireEvent.change(screen.getByLabelText('Key'), { target: { value: 'pplx-made-up-key' } });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Test' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Test' }));
    await screen.findByText('It works. Both made-up lines were right.');
    fireEvent.change(screen.getByLabelText('Key'), { target: { value: 'pplx-another-made-up-key' } });
    expect(screen.queryByText('It works. Both made-up lines were right.')).toBeNull();
    expect((screen.getByRole('button', { name: 'Add' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('a job’s page', () => {
  it('fills in no amount and no limit, and tries only once an amount is typed', async () => {
    answer(view());
    render(<DecisionJobPage />);
    const card = await screen.findByTestId('try-model');
    const amount = within(card).getByLabelText('A test may cost (US dollars)') as HTMLInputElement;
    expect(amount.value).toBe('');
    expect(card.textContent).toContain('Empty means no test runs');
    const go = within(card).getByRole('button', { name: 'Try Decider v1.3' }) as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    for (const label of ['Checks in a minute', 'Checks in a day']) expect((screen.getByLabelText(label) as HTMLInputElement).value).toBe('');
    fireEvent.change(amount, { target: { value: '0.02' } });
    fireEvent.click(go);
    await waitFor(() => expect(posted()).toEqual([['/api/admin/decisions/voice-check', 'POST', { action: 'try', connectionId: 'conn', spendingLimit: '0.02' }]]));
  });

  it('types the voice limits into the meter settings', async () => {
    answer(view());
    render(<DecisionJobPage />);
    const field = await screen.findByLabelText('Checks in a day');
    fireEvent.change(field, { target: { value: '7' } });
    fireEvent.click(within(field.closest('form')!).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(posted()).toEqual([['/api/admin/meter-settings', 'PATCH', { voiceCallsPerDay: 7 }]]));
  });

  it('uses or stops the model being tried, which for voice never sees real words', async () => {
    answer(view({ live: revision({ id: 'live' }), candidate: revision({ id: 'next' }) }));
    render(<DecisionJobPage />);
    const trying = await screen.findByTestId('trying');
    expect(trying.textContent).toContain('made-up lines only');
    expect(trying.textContent).toContain('39 of 40');
    expect(within(trying).queryByRole('button', { name: 'Also try it on real pages' })).toBeNull();
    fireEvent.click(within(trying).getByRole('button', { name: 'Use Decider v1.3' }));
    await waitFor(() => expect(posted()).toEqual([['/api/admin/decisions/voice-check', 'POST', { action: 'promote', revisionId: 'next' }]]));
  });

  it('asks a second time before a Discover model may see real pages', async () => {
    params.slot = 'discover-check';
    answer(view({ candidate: revision({ id: 'next' }) }));
    render(<DecisionJobPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Also try it on real pages' }));
    expect(await screen.findByText('Try Decider v1.3 on real pages?')).toBeTruthy();
    expect(posted()).toEqual([]);
    fireEvent.click(screen.getAllByRole('button', { name: 'Also try it on real pages' }).pop()!);
    await waitFor(() => expect(posted()).toEqual([['/api/admin/decisions/discover-check', 'POST', { action: 'watch', revisionId: 'next' }]]));
  });

  it('shows the screen in Arabic, right to left', async () => {
    const language = jest.spyOn(window.navigator, 'language', 'get').mockReturnValue('ar-KW');
    answer(view({ live: revision({ id: 'live' }) }));
    render(<DecisionJobPage />);
    const inUse = await screen.findByTestId('in-use');
    expect(inUse.closest('[dir="rtl"]')).toBeTruthy();
    expect(within(inUse).getByText('Decider v1.3').tagName).toBe('BDI');
    language.mockRestore();
  });
});
