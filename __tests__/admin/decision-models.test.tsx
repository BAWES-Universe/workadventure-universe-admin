/** @jest-environment jsdom */

import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import DecisionJobPage from '@/app/admin/checks/[job]/page';
import { AddSheet } from '@/app/admin/checks/add-sheet';
import { ChecksSection } from '@/app/admin/checks/section';

/** The Automatic checks section, the add sheet and a check's own page: terms before Add, no amount anywhere, and every change asked for by name. */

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
  slots: slots(), connections: [connection], today: {}, unsureToday: {}, resting: {}, fixed: [], testMicros: { conn: { 'voice-check': 900, 'discover-check': 700, 'picture-check': 800 } },
  voicePerMinute: { value: 600, typed: false }, termsChecked: '2026-12-23', ...extra,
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

describe('the Automatic checks section', () => {
  const live = { live: revision({ id: 'live' }) };

  it('shows the two checks, what each did today, and asks for nothing', async () => {
    answer(data({ slots: slots({ 'discover-check': live, 'voice-check': live }), today: { 'voice-check': 214, 'discover-check': 38 }, unsureToday: { 'discover-check': 3 } }));
    render(<ChecksSection />);
    const pages = await screen.findByTestId('decision-job-community');
    expect(pages.getAttribute('href')).toBe('/admin/checks/community');
    expect(pages.textContent).toContain('Is this page fine to show everyone?');
    expect(pages.textContent).toContain('38 today. 3 were unsure');
    expect(pages.textContent).toContain('Working');
    const voice = screen.getByTestId('decision-job-voice');
    expect(voice.textContent).toContain('Is this meant for the Brick?');
    expect(voice.textContent).toContain('214 today. None unsure');
    expect(screen.getAllByTestId(/^decision-job-/)).toHaveLength(2);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('words the count the same whether or not the page check has a second model now', async () => {
    const both = { live: revision({ id: 'live', fallback: { providerId: 'conn', protocol: 'decisions', model: 'second' } }) };
    answer(data({ slots: slots({ 'discover-check': both }), today: { 'discover-check': 12 }, unsureToday: { 'discover-check': 2 } }));
    render(<ChecksSection />);
    expect((await screen.findByTestId('decision-job-community')).textContent).toContain('12 today. 2 were unsure');
    expect(screen.getByTestId('decision-job-community').textContent).not.toContain('second model');
  });

  it.each([
    ['without', {}],
    ['with', { fallback: { providerId: 'conn', protocol: 'decisions', model: 'second' } }],
  ])('says None unsure for a zero on the page check %s a second model, in both languages', async (_name, extra) => {
    const model = { live: revision({ id: 'live', ...extra }) };
    for (const [language, words] of [['en', '12 today. None unsure'], ['ar', '12 اليوم. لا شيء منها غير مؤكد']]) {
      jest.spyOn(window.navigator, 'language', 'get').mockReturnValue(language);
      answer(data({ slots: slots({ 'discover-check': model }), today: { 'discover-check': 12 }, unsureToday: { 'discover-check': 0 } }));
      const shown = render(<ChecksSection />);
      expect((await screen.findByTestId('decision-job-community')).textContent).toContain(words);
      shown.unmount();
    }
    jest.restoreAllMocks();
  });

  it('before a model is added, says what waits and offers the one step', async () => {
    answer(data({ connections: [] }));
    render(<ChecksSection />);
    expect((await screen.findByTestId('decision-job-community')).textContent).toContain('Not started. New pages wait until it is');
    expect(screen.getByTestId('decision-job-voice').textContent).toContain('Not started. Bricks answer without checking');
    expect(screen.getByText('One step, once')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add a decision model' }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('never says Working about a check that is stopped', async () => {
    answer(data({ slots: slots({ 'discover-check': live, 'voice-check': live }), today: { 'discover-check': 312 }, unsureToday: { 'discover-check': 9 }, resting: { community: { problem: null }, voice: { problem: 'key_refused' } } }));
    render(<ChecksSection />);
    const community = await screen.findByTestId('decision-job-community');
    expect(community.textContent).toContain('Resting');
    // Today's count stays on a resting row
    expect(community.textContent).toContain('Nothing for you to do. 312 today. 9 were unsure');
    expect(screen.getByTestId('decision-job-voice').textContent).toContain('The company refused the key.');
    expect(screen.queryByText('Working')).toBeNull();
  });

  it('says a resting check is resting on its own page too', async () => {
    params.job = 'voice';
    answer(data({ slots: slots({ 'voice-check': live }), resting: { voice: { problem: null } } }));
    render(<DecisionJobPage />);
    expect((await screen.findByTestId('resting')).textContent).toBe('RestingNothing for you to do.');
  });

  it('tells what it fixed by itself, after the fact', async () => {
    const from = new Date(Date.now() - 2 * 60_000).toISOString();
    answer(data({ slots: slots({ 'discover-check': live, 'voice-check': live }), fixed: [
      { job: 'community', why: 'slow', from, back: new Date().toISOString() },
      { job: 'voice', why: 'down', from, back: null },
    ] }));
    render(<ChecksSection />);
    const pages = await screen.findByTestId('fixed-community');
    expect(pages.textContent).toContain('Fixed by itself today');
    expect(pages.textContent).toMatch(/The page check became slow at .+\. New pages waited until .+\. No page was let through unchecked\./);
    const voice = screen.getByTestId('fixed-voice');
    expect(voice.textContent).toContain('Being fixed by itself');
    expect(voice.textContent).toContain('Bricks asked people instead. Nothing was sent without asking.');
  });

  it('reads right to left in Arabic', async () => {
    const language = jest.spyOn(window.navigator, 'language', 'get').mockReturnValue('ar-SA');
    try {
      answer(data());
      render(<ChecksSection />);
      const row = await screen.findByTestId('decision-job-voice');
      expect(row.closest('[dir="rtl"]')).toBeTruthy();
      expect(row.textContent).toContain('هل هذا الكلام موجّه إلى الـ Brick؟');
    } finally {
      language.mockRestore();
    }
  });
});

describe('Add a decision model', () => {
  const models = [{ id: 'pplx-decider-v1.3', name: 'Decider v1.3', inPerM: 0.02, outPerM: 0, image: true }];
  const tests = [
    { job: 'community', slot: 'discover-check', revisionId: 'r1', passed: true, score: { right: 19, total: 20, medianMs: 300, costMicros: 5 }, problem: null },
    { job: 'voice', slot: 'voice-check', revisionId: 'r3', passed: false, score: { right: 30, total: 40, medianMs: 200, costMicros: 5 }, problem: 'wrong_answer' },
  ];

  it('shows the terms first, asks for no amount, and uses only what passed with one tap', async () => {
    answer(data(), (_url, body) => (body.action === 'models' ? { models } : body.action === 'add' ? { added: true, connectionId: 'conn', tests } : { ok: true }));
    render(<AddSheet open onClose={jest.fn()} onChanged={jest.fn()} screen={data() as never} />);
    expect(screen.queryByTestId('company-terms')).toBeNull();
    expect(screen.queryByLabelText('Key')).toBeNull();
    await pick('Company', /Perplexity/);
    expect(screen.getByTestId('company-terms').textContent).toContain('What Perplexity does with it');

    const go = screen.getByRole('button', { name: 'Add and test' }) as HTMLButtonElement;
    expect(screen.queryByLabelText(/cost up to/)).toBeNull();
    expect(screen.getByText(/Trying spends money on your Perplexity account\./)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Key'), { target: { value: 'pplx-made-up-key' } });
    await waitFor(() => expect(posted()).toHaveLength(1));
    await waitFor(() => expect(go.disabled).toBe(false));
    fireEvent.click(go);

    const pages = await screen.findByTestId('ready-community');
    expect(posted()[1]).toEqual(['/api/admin/decisions', 'POST', { action: 'add', company: 'perplexity', key: 'pplx-made-up-key', model: 'pplx-decider-v1.3', termsSeen: '2026-12-23' }]);
    expect(pages.textContent).toContain('19 of 20');
    const voice = screen.getByTestId('ready-voice');
    expect(voice.textContent).not.toContain('In use');
    expect(screen.getAllByRole('button', { name: 'Use' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Use' }));
    await waitFor(() => expect(posted()).toHaveLength(3));
    expect(posted()[2]).toEqual(['/api/admin/decisions', 'POST', { action: 'use', revisions: [{ slot: 'discover-check', revisionId: 'r1' }] }]);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Use' })).toBeNull());
    expect(screen.queryByTestId('month-amount')).toBeNull();
  });

  it('says so and keeps the form when the company gave a wrong answer', async () => {
    answer(data(), (_url, body) => (body.action === 'models' ? { models } : { added: false, test: { works: false, right: 1, total: 2, problem: 'wrong_answer', proof: null, costMicros: 1 } }));
    render(<AddSheet open onClose={jest.fn()} onChanged={jest.fn()} screen={data() as never} />);
    await pick('Company', /Perplexity/);
    fireEvent.change(screen.getByLabelText('Key'), { target: { value: 'pplx-made-up-key' } });
    const go = screen.getByRole('button', { name: 'Add and test' }) as HTMLButtonElement;
    await waitFor(() => expect(go.disabled).toBe(false));
    fireEvent.click(go);
    expect((await screen.findByRole('alert')).textContent).toContain('1');
    expect(screen.queryByTestId('ready-voice')).toBeNull();
    expect((screen.getByLabelText('Key') as HTMLInputElement).value).toBe('pplx-made-up-key');
  });
});

describe('a job’s page', () => {
  it('tries a model with one tap and no amount', async () => {
    answer(data());
    render(<DecisionJobPage />);
    const card = await screen.findByTestId('try-model');
    expect(within(card).queryByRole('textbox')).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: 'Try Decider v1.3' }));
    await waitFor(() => expect(posted()).toEqual([['/api/admin/decisions', 'POST', { action: 'try', connectionId: 'conn', jobs: ['voice'] }]]));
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
