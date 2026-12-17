/** @jest-environment jsdom */
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { getNavItems } from '@/app/admin/config/navigation';
import DecisionsPage from '@/app/admin/decisions/page';

const mockFetch = jest.fn();
const mockReplace = jest.fn();
let mockAdmin = true;
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => mockFetch(...args) }));
jest.mock('@/app/admin/admin-bootstrap-context', () => ({ useIsSuperAdmin: () => mockAdmin }));
jest.mock('@/app/admin/orbit-frame-context', () => ({ useReplacePage: () => mockReplace }));

const api = '/api/admin/decisions';
const providers = [
  { id: 'a', name: 'Fiction', routes: [{ model: 'Pencil', protocol: 'structured-chat' }] },
  { id: 'b', name: 'Illustration', routes: [{ model: 'Brush', protocol: 'decision' }] },
];
const blank = {
  slot: 'discover-check',
  chooseProvider: true,
  live: null,
  candidate: null,
  rollbackTo: null,
  revisions: [],
  events: [],
  spend: { budgetMicros: null, spentMicros: 0, paidRejectRetries: null },
};
const picture = { ...blank, slot: 'picture-check' };
const saved = {
  id: 'saved-id',
  number: 4,
  state: 'saved',
  providerId: 'a',
  model: 'Pencil',
  protocol: 'structured-chat',
  validation: null,
  policyVersion: 'fiction',
  fallback: null,
  capabilities: null,
  estimatedValidationMicros: 71,
  measuredUsage: null,
  retryValidation: false,
};
const candidate = {
  ...saved,
  id: 'watch-id',
  state: 'candidate',
  validation: { passed: true },
  capabilities: { text: true, image: false },
  measuredUsage: { inputTokens: 10, costMicros: 19 },
};
const live = { ...candidate, id: 'live-id', model: 'Ink', state: 'live', number: 3 };
const old = { ...candidate, id: 'retired-id', model: 'Canvas', state: 'retired', number: 2 };
const filled = { ...blank, chooseProvider: false, live, candidate, rollbackTo: old };
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const enter = (node: HTMLElement, value: string) => fireEvent.change(node, { target: { value } });
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const body = (index = 1) => JSON.parse(mockFetch.mock.calls[index][1].body);
const openScreen = (first: unknown = blank) => {
  mockFetch.mockResolvedValueOnce(ok({ slots: [first, picture], providers }));
  return render(<DecisionsPage />);
};

describe('Decisions admin page', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockReplace.mockReset();
    mockAdmin = true;
  });
  afterEach(() => jest.restoreAllMocks());

  it('restricts the entry, screen and fetch to super admins', () => {
    const user = { name: 'Sara', email: 'sara@example.test' };
    const entry = (person: typeof user & { isSuperAdmin?: boolean }) => getNavItems(person).find((item) => item.href === '/admin/decisions');
    expect(entry(user)).toBeUndefined();
    expect(entry({ ...user, isSuperAdmin: true })?.label).toBe('Decisions');
    mockAdmin = false;
    expect(openScreen().container.textContent).toBe('');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('starts both checks empty, saves only the route chosen and never triggers validation', async () => {
    openScreen();
    const discover = within(await screen.findByRole('article', { name: 'Discover check' }));
    const image = within(screen.getByRole('article', { name: 'Picture check' }));
    expect(image.getByText(/needs a picture check/)).toBeTruthy();
    expect(image.getByRole('button', { name: 'Choose provider' })).toBeTruthy();
    fireEvent.click(discover.getByRole('button', { name: 'Choose provider' }));
    expect((screen.getByLabelText('Provider') as HTMLSelectElement).value).toBe('');
    expect((screen.getByLabelText('Fallback') as HTMLSelectElement).value).toBe('');
    enter(screen.getByLabelText('Provider'), 'a');
    enter(screen.getByLabelText('Policy version'), 'fiction');
    expect(button('Save').disabled).toBe(true);
    enter(screen.getByLabelText('Model and protocol'), JSON.stringify(['Pencil', 'structured-chat']));
    expect(button('Save').disabled).toBe(false);
    enter(screen.getByLabelText('Fallback'), 'b');
    expect(button('Save').disabled).toBe(true);
    enter(screen.getByLabelText('Fallback'), '');
    enter(screen.getByLabelText('Policy version'), 'no instructions');
    expect(button('Save').disabled).toBe(true);
    enter(screen.getByLabelText('Policy version'), 'fiction');
    mockFetch.mockResolvedValueOnce(ok({ slot: { ...blank, revisions: [saved], events: [{ id: 'save' }] } }));
    fireEvent.click(button('Save'));
    expect(await screen.findByText(/Saved/)).toBeTruthy();
    expect(mockFetch.mock.calls[1][0]).toBe(api + '/discover-check');
    expect(body()).toEqual({
      action: 'save',
      providerId: 'a',
      protocol: 'structured-chat',
      model: 'Pencil',
      policyVersion: 'fiction',
      fallback: null,
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('sends a chosen fallback and cannot carry over a model when the provider changes', async () => {
    openScreen();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Choose provider' }))[1]);
    enter(screen.getByLabelText('Provider'), 'a');
    enter(screen.getByLabelText('Model and protocol'), JSON.stringify(['Pencil', 'structured-chat']));
    enter(screen.getByLabelText('Policy version'), 'p-1');
    enter(screen.getByLabelText('Provider'), 'b');
    expect(button('Save').disabled).toBe(true);
    enter(screen.getByLabelText('Model and protocol'), JSON.stringify(['Brush', 'decision']));
    enter(screen.getByLabelText('Fallback'), 'a');
    enter(screen.getAllByLabelText('Model and protocol')[1], JSON.stringify(['Pencil', 'structured-chat']));
    mockFetch.mockResolvedValueOnce(ok({ slot: { ...picture, events: [{ id: 'saved' }] } }));
    fireEvent.click(button('Save'));
    await waitFor(() => expect(screen.queryByText('Policy version')).toBeNull());
    expect(mockFetch.mock.calls[1][0]).toBe(api + '/picture-check');
    expect(body()).toEqual({
      action: 'save',
      providerId: 'b',
      model: 'Brush',
      protocol: 'decision',
      policyVersion: 'p-1',
      fallback: { providerId: 'a', model: 'Pencil', protocol: 'structured-chat' },
    });
  });

  it('requires a fresh exact decimal for each paid run without a default, suggestion, or automatic retry', async () => {
    openScreen({ ...blank, revisions: [saved] });
    const input = (await screen.findByLabelText(/Spending limit/)) as HTMLInputElement;
    expect(input.value).toBe('');
    expect(input.hasAttribute('placeholder')).toBe(false);
    expect(input.autocomplete).toBe('off');
    expect(screen.getByText(/real Discover content/)).toBeTruthy();
    for (const value of ['0', '-1', '1e2', ' ', '0.0000001', '0.000000', '9999999999999999999999']) {
      enter(input, value);
      expect(button('Validate').disabled).toBe(true);
    }
    const decimal = '0.000071';
    enter(input, decimal);
    mockFetch.mockResolvedValueOnce(
      ok({
        slot: {
          ...blank,
          revisions: [{ ...saved, validation: { passed: false, tests: [{ ok: false, code: 'spending_limit_reached' }] } }],
          events: [{ id: 'failed' }],
        },
      }),
    );
    fireEvent.click(button('Validate'));
    expect(await screen.findByText(/Validation stopped to stay within/)).toBeTruthy();
    expect(body()).toEqual({ action: 'validate', revisionId: saved.id, spendingLimit: decimal });
    expect((screen.getByLabelText(/Spending limit/) as HTMLInputElement).value).toBe('');
    expect(button('Validate').disabled).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('blocks an unpriced route and a second validation in flight', async () => {
    openScreen({
      ...blank,
      revisions: [
        { ...saved, estimatedValidationMicros: null },
        { ...saved, id: 'testing', state: 'validating' },
      ],
    });
    expect(await screen.findByText(/verified spending bound/)).toBeTruthy();
    expect(screen.getAllByText(/Validating/).length).toBeGreaterThan(0);
    expect(screen.queryByText('Validate')).toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('clears all settings when access is lost', async () => {
    openScreen({ ...blank, revisions: [saved] });
    mockFetch.mockResolvedValueOnce({ ok: false, status: 403 });
    const run = await screen.findByRole('button', { name: 'Validate' });
    enter(screen.getByLabelText(/Spending limit/), '0.000071');
    fireEvent.click(run);
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/admin'));
    expect(screen.queryByText('Pencil')).toBeNull();
    expect(body()).toEqual({ action: 'validate', revisionId: saved.id, spendingLimit: '0.000071' });
  });

  it('separates coverage, price and usage and binds evidence to the candidate on screen', async () => {
    openScreen(filled);
    expect(await screen.findByText('Pencil')).toBeTruthy();
    expect(screen.getAllByText('Current live')).toHaveLength(2);
    expect(screen.getAllByText('Candidate · Watching only')).toHaveLength(2);
    expect(screen.getAllByText('Text')).toHaveLength(2);
    expect(screen.queryByText('Image')).toBeNull();
    expect(screen.getAllByText('Estimated validation price')[0].parentElement?.textContent).toContain('0.000071');
    expect(screen.getAllByText('Last validation cost')[0].parentElement?.textContent).toContain('0.000019');
    expect(screen.getAllByText('Measured usage')).toHaveLength(2);
    expect(screen.getAllByText('10 input tokens')).toHaveLength(2);
    const evidence = screen.getByLabelText('Evidence for promotion');
    enter(evidence, '   ');
    expect(button('Promote').disabled).toBe(true);
    enter(evidence, ' Fixture passed ');
    mockFetch.mockResolvedValueOnce(ok({ slot: { ...filled, candidate: null, live: candidate, events: [{ id: 'promote' }] } }));
    fireEvent.click(button('Promote'));
    await waitFor(() => expect(screen.queryByText('Promote')).toBeNull());
    expect(body()).toEqual({ action: 'promote', evidence: 'Fixture passed', revisionId: candidate.id });
  });

  it('never offers a failed candidate or a failed rollback target', async () => {
    const validation = { passed: false };
    openScreen({ ...filled, candidate: { ...candidate, validation }, rollbackTo: { ...old, validation } });
    expect(await screen.findByText('Pencil')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Promote' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Roll back' })).toBeNull();
  });

  it('shows the target before rollback and only reloads after a lost reply', async () => {
    openScreen(filled);
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back' }));
    expect(screen.getByText(/Canvas/)).toBeTruthy();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    mockFetch.mockRejectedValueOnce(new Error('private'));
    fireEvent.click(button('Roll back'));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByText('private')).toBeNull();
    expect(body()).toEqual({ action: 'rollback', revisionId: old.id });
    mockFetch.mockResolvedValueOnce(ok({ slots: [blank, picture], providers }));
    fireEvent.click(button('Reload'));
    expect(await screen.findByText('Discover check')).toBeTruthy();
    expect(mockFetch.mock.calls[2]).toEqual([api, { cache: 'no-store' }]);
  });

  it('renders RTL and sends the exact value for an Arabic decimal after an interrupted validation', async () => {
    jest.spyOn(navigator, 'language', 'get').mockReturnValue('ar-KW');
    const { container } = openScreen({ ...blank, revisions: [{ ...saved, state: 'validating', retryValidation: true }] });
    const input = await screen.findByLabelText(/حدّ الإنفاق/);
    expect(container.querySelector('section')?.dir).toBe('rtl');
    expect(screen.getByText('فحص الصور')).toBeTruthy();
    enter(input, '٠٫٠٠٠٠٧١');
    mockFetch.mockResolvedValueOnce(ok({ slot: { ...blank, candidate, events: [{ id: 'next' }] } }));
    fireEvent.click(button('تحقّق'));
    expect(await screen.findByText('اعتماد المرشّح')).toBeTruthy();
    expect(body().spendingLimit).toBe('0.000071');
  });

  it('spending for real checks: both fields start empty, an empty field means none, and only exact values are sent', async () => {
    openScreen();
    const discover = within(await screen.findByRole('article', { name: 'Discover check' }));
    const budget = discover.getByLabelText('Budget for real checks (USD)') as HTMLInputElement;
    const retries = discover.getByLabelText('Retries after a paid answer was rejected') as HTMLInputElement;
    expect([budget.value, retries.value]).toEqual(['', '']);
    expect(discover.getByText(/no real check is made/)).toBeTruthy();
    // The budget is one lifetime total, shared by Live and watching
    expect(discover.getByText(/shared by the Live and the watching Candidate checks/)).toBeTruthy();
    expect(discover.getByText(/never resets/)).toBeTruthy();
    const save = discover.getByRole('button', { name: 'Save spending' }) as HTMLButtonElement;
    for (const bad of ['0', '1e3', '0.0000001', '-1', 'abc']) {
      enter(budget, bad);
      expect(save.disabled).toBe(true);
    }
    enter(budget, '');
    enter(retries, '1.5');
    expect(save.disabled).toBe(true);
    enter(retries, '');
    mockFetch.mockResolvedValueOnce(ok({ slot: { ...blank, events: [{ id: 'limits-1' }] } }));
    fireEvent.click(save);
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
    expect(body()).toEqual({ action: 'limits', budget: null, paidRejectRetries: null });
    mockFetch.mockClear();
    // A saved change reloads the box: look it up again
    await waitFor(() => expect(screen.getByRole('article', { name: 'Discover check' }).closest('fieldset')?.disabled).toBe(false));
    const again = within(screen.getByRole('article', { name: 'Discover check' }));
    enter(again.getByLabelText('Budget for real checks (USD)'), '0.25');
    enter(again.getByLabelText('Retries after a paid answer was rejected'), '2');
    mockFetch.mockResolvedValueOnce(ok({ slot: { ...blank, events: [{ id: 'limits-2' }], spend: { budgetMicros: 250000, spentMicros: 4, paidRejectRetries: 2 } } }));
    fireEvent.click(again.getByRole('button', { name: 'Save spending' }));
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    expect(body(0)).toEqual({ action: 'limits', budget: '0.25', paidRejectRetries: 2 });
    expect(await screen.findByDisplayValue('0.25')).toBeTruthy();
  });

  it('spending in Arabic digits is sent as plain digits', async () => {
    jest.spyOn(navigator, 'language', 'get').mockReturnValue('ar-KW');
    openScreen();
    const input = await screen.findAllByLabelText('ميزانية الفحوص الفعلية بالدولار الأمريكي');
    enter(input[0], '٠٫٥');
    enter(screen.getAllByLabelText('عدد إعادة المحاولة بعد ردّ مدفوع تمّ رفضه')[0], '٣');
    mockFetch.mockResolvedValueOnce(ok({ slot: { ...blank, events: [{ id: 'limits-3' }] } }));
    fireEvent.click(screen.getAllByRole('button', { name: 'حفظ حدود الإنفاق' })[0]);
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
    expect(body()).toEqual({ action: 'limits', budget: '0.5', paidRejectRetries: 3 });
  });
});
