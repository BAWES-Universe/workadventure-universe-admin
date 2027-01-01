/** @jest-environment jsdom */

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

/** The Limits section of the Universe AI page (#666): every limit a super admin sets, each saved as soon as it is picked. */

const fetchMock = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));
const mockAddToast = jest.fn();
jest.mock('@/components/ui/toast', () => ({ useToast: () => ({ addToast: mockAddToast }) }));

import { UniverseAiLimits, readInstantLimits } from '@/app/admin/components/limits';
import { SERVER_LIMITS_RECOMMENDED } from '@/lib/bot-limit-values';
import { VOICE_LIMITS_RECOMMENDED } from '@/lib/voice-limit-values';

// What /api/admin/instant says for two of its limits: money held in millionths of a dollar, shares in hundredths of a percent
const instant: { on?: boolean; goodwillMaxMicros?: number | null; markupBps?: number | null; maxRunsPerQuestion?: number | null } = {};
const instantViews = () => ({
  goodwillMaxMicros: { value: instant.goodwillMaxMicros ?? null, range: { min: 0, max: 1_000_000_000 }, recommended: null, label: 'Most one give-back may be', hint: 'Empty: nothing is given back for “Didn’t work”.', unit: 'micros', required: false },
  markupBps: { value: instant.markupBps ?? null, range: { min: 0, max: 100_000 }, recommended: null, label: 'Added to Composio’s charge for what the person pays', hint: 'In hundredths of a percent.', unit: 'bps', required: false },
  maxRunsPerQuestion: { value: instant.maxRunsPerQuestion === undefined ? 8 : instant.maxRunsPerQuestion, range: { min: 1, max: 1000 }, recommended: null, label: 'Most research runs for one question', hint: 'Empty: no bound per question.', unit: 'count', required: false },
});

function answer(limits = SERVER_LIMITS_RECOMMENDED, voice = VOICE_LIMITS_RECOMMENDED, memberAllowanceMicros: number | null = null) {
  let allowance = memberAllowanceMicros;
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    // The computer allowance for each member (game #1999) is the meter's setting, read and saved on its own route
    if (url === '/api/admin/meter-settings') {
      if (init?.method === 'PATCH') allowance = JSON.parse(String(init.body)).memberAllowanceMicros;
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ settings: { memberAllowanceMicros: allowance }, missing: [] }) });
    }
    // Instant Apps' limits (spec v3 O2) come from their own route
    if (url === '/api/admin/instant') {
      if (init?.method === 'PATCH') Object.assign(instant, JSON.parse(String(init.body)));
      return Promise.resolve({ ok: instant.on !== false, status: instant.on !== false ? 200 : 404, json: () => Promise.resolve({ limits: instantViews() }) });
    }
    // The voice limits (#792) are read and saved on their own route
    if (url === '/api/admin/voice-limits') {
      const change = init?.method === 'PATCH' ? JSON.parse(String(init.body)) : {};
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ limits: { ...voice, ...change }, revision: 1 }) });
    }
    if (init?.method === 'PATCH') {
      const change = JSON.parse(String(init.body));
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            limits: {
              universeAi: { ...limits.universeAi, ...change.universeAi },
              artifacts: { ...limits.artifacts, ...change.artifacts },
              guard: change.guard ?? limits.guard,
              fairUsage: { ...limits.fairUsage, ...change.fairUsage },
              files: { ...limits.files, ...change.files },
              bricks: { ...limits.bricks, ...change.bricks },
            },
          }),
      });
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ limits }) });
  });
}

beforeEach(() => {
  for (const key of Object.keys(instant)) delete (instant as Record<string, unknown>)[key];
  fetchMock.mockReset();
  mockAddToast.mockReset();
});

describe('Universe AI limits', () => {
  it('shows every row with its value, the recommended ones marked', async () => {
    answer();
    render(<UniverseAiLimits />);
    expect(await screen.findByText('Replies on Universe AI')).toBeTruthy();
    for (const label of ['Longest reply', 'Steps in one reply', 'Keep going when cut off', 'Messages it remembers', 'Reads from a page or file', 'Room to work in one reply', 'Newest files it sees', 'Files found in one search', 'Reads from an earlier file', 'Wait for the AI', 'Text kept from a file', 'Files Bricks can find again', 'Guests’ files', 'Size of one version', 'Versions kept', 'Time to save', 'Media added in one save', 'Files in one artifact', 'Replies for a signed-in person', 'Replies for a guest', 'Replies for all guests on one Brick']) {
      expect(screen.getByText(label)).toBeTruthy();
    }
    expect(screen.getAllByText('32,000 tokens').length).toBeGreaterThan(0);
    expect(screen.getAllByText('All of them').length).toBeGreaterThan(0);
    expect(screen.getByRole('switch', { name: /Say when nothing was saved/ }).getAttribute('aria-checked')).toBe('true');
  });

  it('saves a picked value and shows it, with what is recommended next to it', async () => {
    answer();
    render(<UniverseAiLimits />);
    fireEvent.click(await screen.findByTestId('limit-size'));
    fireEvent.click(await screen.findByRole('radio', { name: /10 MB/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getAllByText('Recommended: 2 MB').length).toBeGreaterThan(0));
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(patch?.[0]).toBe('/api/admin/bot-limits');
    expect(JSON.parse(patch?.[1].body)).toEqual({ artifacts: { size: 10 } });
  });

  it('types a value of its own in a field that sits beside the Other choice, not inside its button', async () => {
    answer();
    render(<UniverseAiLimits />);
    fireEvent.click(await screen.findByTestId('limit-size'));
    fireEvent.click(await screen.findByRole('radio', { name: /Other/ }));
    const field = await screen.findByLabelText(/Size of one version, in/);
    expect(field.closest('button')).toBeNull();
    fireEvent.change(field, { target: { value: '7' } });
    fireEvent.click(screen.getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')?.[1]?.body))).toEqual({ artifacts: { size: 7 } }));
  });

  it('says on the sheet what Other can be, and turns down a number outside it (#1508)', async () => {
    answer();
    render(<UniverseAiLimits />);
    fireEvent.click(await screen.findByTestId('limit-results'));
    fireEvent.click(await screen.findByRole('radio', { name: /Other/ }));
    expect((await screen.findByTestId('limit-results-range')).textContent).toBe('Between 1 and 100 files.');
    fireEvent.change(screen.getByLabelText(/Files found in one search, in/), { target: { value: '500' } });
    expect(screen.getByRole('alert').textContent).toBe('Between 1 and 100 files.');
    expect((screen.getByRole('button', { name: /Save/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Files found in one search, in/), { target: { value: '30' } });
    fireEvent.click(screen.getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')?.[1]?.body))).toEqual({ universeAi: { results: 30 } }));
  });

  it('turns down typed text that is not a plain number instead of saving a changed one', async () => {
    answer();
    render(<UniverseAiLimits />);
    fireEvent.click(await screen.findByTestId('limit-results'));
    fireEvent.click(await screen.findByRole('radio', { name: /Other/ }));
    const field = screen.getByLabelText(/Files found in one search, in/);
    for (const typed of ['-50', '1e2', '5-0']) {
      fireEvent.change(field, { target: { value: typed } });
      expect(screen.getByRole('alert').textContent).toBe('Between 1 and 100 files.');
      expect((screen.getByRole('button', { name: /Save/ }) as HTMLButtonElement).disabled).toBe(true);
    }
    fireEvent.change(field, { target: { value: ' 3 0 ' } });
    expect(screen.queryByRole('alert')).toBeNull();
    expect((screen.getByRole('button', { name: /Save/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('turns down "Reads from an earlier file" above "Reads from a page or file" with the line that says why, never cutting it', async () => {
    answer({ ...SERVER_LIMITS_RECOMMENDED, universeAi: { ...SERVER_LIMITS_RECOMMENDED.universeAi, read: 10000 } });
    render(<UniverseAiLimits />);
    fireEvent.click(await screen.findByTestId('limit-part'));
    fireEvent.click(await screen.findByRole('radio', { name: /20,000 characters/ }));
    expect((await screen.findByTestId('limit-part-above')).textContent).toBe("Reads from an earlier file can't be more than Reads from a page or file (10,000 characters).");
    expect((screen.getByRole('button', { name: /Save/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
  });

  it('saves what bots keep of the files in their chats, a guest\'s days included', async () => {
    answer();
    render(<UniverseAiLimits />);
    fireEvent.click(await screen.findByTestId('limit-guestDays'));
    fireEvent.click(await screen.findByRole('radio', { name: /7 days/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')?.[1]?.body))).toEqual({ files: { guestDays: 7 } }));
  });

  it('shows the Brick for guests\' two numbers under Bricks and saves one on the limits route (game #1997)', async () => {
    answer();
    render(<UniverseAiLimits />);
    expect(await screen.findByText('Bricks')).toBeTruthy();
    expect(screen.getByText('Replies for a guest from the Brick for guests')).toBeTruthy();
    expect(screen.getByText('Replies for all guests from the Brick for guests, in one universe')).toBeTruthy();
    expect(screen.getByTestId('limit-guestReplies').textContent).toContain('10 replies');
    expect(screen.getByTestId('limit-universePool').textContent).toContain('200 replies');
    fireEvent.click(screen.getByTestId('limit-guestReplies'));
    fireEvent.click(await screen.findByRole('radio', { name: /20 replies/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')?.[1]?.body))).toEqual({ bricks: { guestReplies: 20 } }));
  });

  it('shows how long a Brick waits for someone it is guiding and saves it', async () => {
    answer();
    render(<UniverseAiLimits />);
    expect(await screen.findByText('Seconds a Brick waits for someone it is guiding')).toBeTruthy();
    expect(screen.getByTestId('limit-guideWaitSeconds').textContent).toContain('30 seconds');
    fireEvent.click(screen.getByTestId('limit-guideWaitSeconds'));
    fireEvent.click(await screen.findByRole('radio', { name: /1 minute/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')?.[1]?.body))).toEqual({ bricks: { guideWaitSeconds: 60 } }));
  });

  it('updates the open guide sheet on a language change and keeps the unsaved entry', async () => {
    const language = jest.spyOn(navigator, 'language', 'get').mockReturnValue('en-US');
    try {
      answer();
      render(<UniverseAiLimits />);
      fireEvent.click(await screen.findByTestId('limit-guideWaitSeconds'));
      const dialog = await screen.findByRole('dialog');
      fireEvent.click(screen.getByRole('radio', { name: 'Other' }));
      const field = screen.getByRole('textbox') as HTMLInputElement;
      fireEvent.change(field, { target: { value: '48' } });

      language.mockReturnValue('ar-SA');
      fireEvent(window, new Event('languagechange'));
      expect(screen.getByRole('dialog', { name: /عدد الثواني التي ينتظر فيها/ })).toBe(dialog);
      expect(dialog.textContent).toContain('ينتظر Brick هذه المدة');
      expect([dialog.lang, dialog.dir]).toEqual(['ar-SA', 'rtl']);
      expect(screen.getByRole('textbox').getAttribute('aria-label')).toContain('بالثواني');
      expect(field.value).toBe('48');
      fireEvent.change(field, { target: { value: '٤٥' } });

      language.mockReturnValue('en-US');
      fireEvent(window, new Event('languagechange'));
      expect(screen.getByRole('dialog', { name: /Seconds a Brick waits/ })).toBe(dialog);
      expect(dialog.textContent).toContain('How long a Brick waits');
      expect([dialog.lang, dialog.dir]).toEqual(['en-US', 'ltr']);
      expect(screen.getByRole('textbox')).toBe(field);
      expect(field.value).toBe('٤٥');
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')?.[1]?.body))).toEqual({ bricks: { guideWaitSeconds: 45 } }));
    } finally {
      language.mockRestore();
    }
  });

  it('shows the guide wait in Arabic, checks its bounds and saves only that limit', async () => {
    const previous = document.documentElement.lang;
    document.documentElement.lang = 'ar-SA';
    try {
      answer();
      render(<UniverseAiLimits />);
      const row = await screen.findByTestId('limit-guideWaitSeconds');
      expect(row.dir).toBe('rtl');
      expect(row.textContent).toContain('30 ثانية');
      fireEvent.click(row);
      const dialog = await screen.findByRole('dialog');
      expect(dialog.dir).toBe('rtl');
      expect(dialog.textContent).toContain('موصى به');
      expect(dialog.textContent).toContain('دقيقة واحدة');
      fireEvent.click(screen.getByRole('radio', { name: 'قيمة أخرى' }));
      const field = screen.getByRole('textbox');
      const save = screen.getByRole('button', { name: 'حفظ' }) as HTMLButtonElement;
      fireEvent.change(field, { target: { value: '٦٠١' } });
      expect(save.disabled).toBe(true);
      expect(screen.getByRole('alert').textContent).toContain('من 5 إلى 600 ثانية');
      fireEvent.change(field, { target: { value: '٤٥' } });
      fireEvent.click(save);
      await waitFor(() => expect(JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')?.[1]?.body))).toEqual({ bricks: { guideWaitSeconds: 45 } }));
      await waitFor(() => expect(mockAddToast).toHaveBeenCalledWith(expect.objectContaining({ description: 'تم الحفظ' })));
    } finally {
      document.documentElement.lang = previous;
    }
  });

  it('turns media in artifacts off with None (#1510)', async () => {
    answer();
    render(<UniverseAiLimits />);
    fireEvent.click(await screen.findByTestId('limit-media'));
    fireEvent.click(await screen.findByRole('radio', { name: /None/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')?.[1]?.body))).toEqual({ artifacts: { media: 0 } }));
  });

  it('shows the two numbers for Bricks, and saves each on its own (game #1996)', async () => {
    answer();
    render(<UniverseAiLimits />);
    expect(await screen.findByText('Bricks')).toBeTruthy();
    expect(screen.getByText('Days a deleted Brick can be brought back')).toBeTruthy();
    expect(screen.getByText('Its chat, what it remembers and its files wait this long, then go for good.')).toBeTruthy();
    expect(screen.getByText('Times a job comes back before Brick suggests a Brick for it')).toBeTruthy();
    fireEvent.click(screen.getByTestId('limit-undoDays'));
    fireEvent.click(await screen.findByRole('radio', { name: /14 days/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')?.[1]?.body))).toEqual({ bricks: { undoDays: 14 } }));
    await waitFor(() => expect(screen.getAllByText('Recommended: 7 days').length).toBeGreaterThan(0));
    fetchMock.mockClear();
    answer();
    fireEvent.click(screen.getByTestId('limit-offerAfter'));
    fireEvent.click(await screen.findByRole('radio', { name: /5 times/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')?.[1]?.body))).toEqual({ bricks: { offerAfter: 5 } }));
  });

  it('puts the computer allowance first in Bricks: "Not set" with nothing recommended, then saved in dollars (game #1999)', async () => {
    answer();
    render(<UniverseAiLimits />);
    const row = await screen.findByTestId('limit-computerMonth');
    expect(row.textContent).toContain('Computer allowance for each member, a month');
    expect(row.textContent).toContain('Not set');
    expect(row.textContent).not.toContain('Recommended');
    // It is the first row of the Bricks group, above the two rows that were there
    const group = screen.getByLabelText('Bricks');
    expect(group.querySelectorAll('[data-testid^="limit-"]')[0]?.getAttribute('data-testid')).toBe('limit-computerMonth');
    fireEvent.click(row);
    // No choice on its sheet is marked recommended: the starting value comes from our own test
    const sheet = (await screen.findByRole('dialog')) as HTMLElement;
    expect(sheet.textContent).not.toContain('Recommended');
    fireEvent.click(await screen.findByRole('radio', { name: /\$5/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => url === '/api/admin/meter-settings' && init?.method === 'PATCH')).toBe(true));
    const patch = fetchMock.mock.calls.find(([url, init]) => url === '/api/admin/meter-settings' && init?.method === 'PATCH')!;
    expect(JSON.parse(String(patch[1].body))).toEqual({ memberAllowanceMicros: 5_000_000 });
    await waitFor(() => expect(screen.getByTestId('limit-computerMonth').textContent).toContain('$5'));
    // Once set it still names no recommended value, never "Recommended: -1 dollars"
    expect(screen.getByTestId('limit-computerMonth').textContent).not.toContain('Recommended');
    // Never saved through the bot limits route
    expect(fetchMock.mock.calls.some(([url, init]) => url === '/api/admin/bot-limits' && init?.method === 'PATCH')).toBe(false);
  });

  it('keeps the Brick limits that were read when only the computer allowance could not be (game #1999)', async () => {
    answer();
    const ok = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => (url === '/api/admin/meter-settings' ? Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) }) : ok(url, init)));
    render(<UniverseAiLimits />);
    expect(await screen.findByText('Days a deleted Brick can be brought back')).toBeTruthy();
    expect(screen.getByText(/We couldn’t load the computer allowance/)).toBeTruthy();
    expect(screen.queryByTestId('limit-computerMonth')).toBeNull();
    // Trying again brings its row in, first
    fetchMock.mockImplementation(ok);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    const row = await screen.findByTestId('limit-computerMonth');
    expect(screen.getByLabelText('Bricks').querySelectorAll('[data-testid^="limit-"]')[0]).toBe(row);
  });

  it('a saved rollout budget whose standing could not be read drops the old figures instead of pairing them with the new budget', async () => {
    answer();
    const ok = fetchMock.getMockImplementation()!;
    let budget = 20_000_000;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url !== '/api/admin/meter-settings') return ok(url, init);
      if (init?.method === 'PATCH') {
        budget = JSON.parse(String(init.body)).rolloutBudgetMicros;
        // Saved, but this month's standing could not be read
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ settings: { memberAllowanceMicros: null, rolloutBudgetMicros: budget }, rollout: null }) });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ settings: { memberAllowanceMicros: null, rolloutBudgetMicros: budget }, rollout: { issuedMicros: 5_000_000, notGivenPeople: 0 }, missing: [] }) });
    });
    render(<UniverseAiLimits />);
    const row = await screen.findByTestId('limit-rolloutBudget');
    await waitFor(() => expect(screen.getByTestId('limit-rolloutBudget').textContent).toContain('Issued $5.00 of $20.00 this month'));
    fireEvent.click(row);
    fireEvent.click(await screen.findByRole('radio', { name: /Other/ }));
    fireEvent.change(screen.getByLabelText(/Rollout budget for grants.*in dollars/), { target: { value: '40' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByTestId('limit-rolloutBudget').textContent).toContain('$40'));
    expect(screen.getByTestId('limit-rolloutBudget').textContent).not.toContain('Issued');
  });

  it('takes a computer allowance of its own in dollars and cents', async () => {
    answer(SERVER_LIMITS_RECOMMENDED, VOICE_LIMITS_RECOMMENDED, 5_000_000);
    render(<UniverseAiLimits />);
    const row = await screen.findByTestId('limit-computerMonth');
    expect(row.textContent).toContain('$5');
    expect(row.textContent).not.toContain('Recommended');
    fireEvent.click(row);
    fireEvent.click(await screen.findByRole('radio', { name: /Other/ }));
    fireEvent.change(screen.getByLabelText(/Computer allowance for each member, a month, in dollars/), { target: { value: '7.50' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => url === '/api/admin/meter-settings' && init?.method === 'PATCH')).toBe(true));
    const patch = fetchMock.mock.calls.find(([url, init]) => url === '/api/admin/meter-settings' && init?.method === 'PATCH')!;
    expect(JSON.parse(String(patch[1].body))).toEqual({ memberAllowanceMicros: 7_500_000 });
  });

  it('lets a 0 typed into Other be saved where the limit’s own range starts at 0, and not an empty one', async () => {
    answer();
    render(<UniverseAiLimits />);
    fireEvent.click(await screen.findByTestId('limit-markupBps'));
    fireEvent.click(await screen.findByRole('radio', { name: /Other/ }));
    const field = screen.getByLabelText(/Added to Composio’s charge for what the person pays, in percent/);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(field, { target: { value: '0' } });
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => url === '/api/admin/instant' && init?.method === 'PATCH')).toBe(true));
    expect(JSON.parse(String(fetchMock.mock.calls.find(([url, init]) => url === '/api/admin/instant' && init?.method === 'PATCH')![1].body))).toEqual({ markupBps: 0 });
  });

  it('the most research runs for one question can be emptied again: "No bound" saves it empty', async () => {
    answer();
    render(<UniverseAiLimits />);
    const row = await screen.findByTestId('limit-maxRunsPerQuestion');
    expect(row.textContent).toContain('8 runs');
    fireEvent.click(row);
    fireEvent.click(await screen.findByRole('radio', { name: /No bound/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => url === '/api/admin/instant' && init?.method === 'PATCH')).toBe(true));
    expect(JSON.parse(String(fetchMock.mock.calls.find(([url, init]) => url === '/api/admin/instant' && init?.method === 'PATCH')![1].body))).toEqual({ maxRunsPerQuestion: null });
    await waitFor(() => expect(screen.getByTestId('limit-maxRunsPerQuestion').textContent).toContain('Not set'));
  });

  it('reads Instant limits only when each row has its value, its recommendation and whether it is required', () => {
    const row = { label: 'L', hint: 'H', range: { min: 0, max: 10 }, unit: 'count' };
    expect(readInstantLimits({ limits: { a: row } })).toBeNull();
    expect(readInstantLimits({ limits: { a: { ...row, value: 3, recommended: null, required: false } } })).not.toBeNull();
  });

  it('shows the Instant Apps limits as the route says them: dollars and percents, "Not set" with nothing recommended, saved in its own units', async () => {
    answer();
    render(<UniverseAiLimits />);
    const give = await screen.findByTestId('limit-goodwillMaxMicros');
    expect(give.textContent).toContain('Most one give-back may be');
    expect(give.textContent).toContain('Not set');
    expect(give.textContent).not.toContain('Recommended');
    fireEvent.click(give);
    fireEvent.click(await screen.findByRole('radio', { name: /Other/ }));
    fireEvent.change(screen.getByLabelText(/Most one give-back may be, in dollars/), { target: { value: '0.50' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => url === '/api/admin/instant' && init?.method === 'PATCH')).toBe(true));
    expect(JSON.parse(String(fetchMock.mock.calls.find(([url, init]) => url === '/api/admin/instant' && init?.method === 'PATCH')![1].body))).toEqual({ goodwillMaxMicros: 500_000 });
    await waitFor(() => expect(screen.getByTestId('limit-goodwillMaxMicros').textContent).toContain('$0.5'));
    fireEvent.click(screen.getByTestId('limit-markupBps'));
    fireEvent.click(await screen.findByRole('radio', { name: /Other/ }));
    fireEvent.change(screen.getByLabelText(/Added to Composio’s charge for what the person pays, in percent/), { target: { value: '12.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url, init]) => url === '/api/admin/instant' && init?.method === 'PATCH')).toHaveLength(2));
    expect(JSON.parse(String(fetchMock.mock.calls.filter(([url, init]) => url === '/api/admin/instant' && init?.method === 'PATCH')[1][1].body))).toEqual({ markupBps: 1250 });
  });

  it('shows no Instant Apps group when its route is not there', async () => {
    instant.on = false;
    answer();
    render(<UniverseAiLimits />);
    expect(await screen.findByTestId('limit-computerMonth')).toBeTruthy();
    expect(screen.queryByLabelText('Instant Apps')).toBeNull();
  });

  it('saves the switch', async () => {
    answer();
    render(<UniverseAiLimits />);
    fireEvent.click(await screen.findByRole('switch', { name: /Say when nothing was saved/ }));
    await waitFor(() => expect(screen.getByRole('switch', { name: /Say when nothing was saved/ }).getAttribute('aria-checked')).toBe('false'));
    expect(JSON.parse(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')?.[1].body)).toEqual({ guard: false });
  });

  it('shows the 7 voice limits after Fair usage and saves one on its own route (#792)', async () => {
    answer();
    render(<UniverseAiLimits />);
    expect(await screen.findByText('Voice, for all Bricks')).toBeTruthy();
    expect(screen.getByText('People with their own voice key can change the first four on their key.')).toBeTruthy();
    for (const label of ['Longest turn', 'Longest spoken reply', 'Longest reply in time', 'Listening a day', 'Keep talking without its name', 'Replies kept for text', 'Voice replies for a guest']) {
      expect(screen.getByText(label)).toBeTruthy();
    }
    expect(screen.getByTestId('limit-turnSeconds').textContent).toContain('3 minutes');
    expect(screen.getByTestId('limit-textReserveShare').textContent).toContain('1 in 6');
    fireEvent.click(screen.getByTestId('limit-guestVoiceReplies'));
    fireEvent.click(await screen.findByRole('radio', { name: /5 replies/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => url === '/api/admin/voice-limits' && init?.method === 'PATCH')).toBe(true));
    const patch = fetchMock.mock.calls.find(([url, init]) => url === '/api/admin/voice-limits' && init?.method === 'PATCH')!;
    expect(JSON.parse(String(patch[1].body))).toEqual({ guestVoiceReplies: 5 });
    await waitFor(() => expect(screen.getByTestId('limit-guestVoiceReplies').textContent).toContain('5 replies'));
  });

  it('says it could not load, with a way to try again', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: () => Promise.resolve({}) });
    render(<UniverseAiLimits />);
    expect(await screen.findByText(/We couldn’t load the limits/)).toBeTruthy();
    answer();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Replies on Universe AI')).toBeTruthy();
  });
});
