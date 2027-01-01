/** @jest-environment jsdom */

import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/** The short Limits page: what each person gets, what everyone shares, and one line to the safety limits. */

const fetchMock = jest.fn();
const replacePage = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));
jest.mock('@/components/ui/toast', () => ({ useToast: () => ({ addToast: jest.fn() }) }));
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('@/app/admin/orbit-frame-context', () => ({ useReplacePage: () => replacePage }));

import LimitsPage from '@/app/admin/limits/page';

const money = (amountMicros: number | null) => ({ set: amountMicros !== null, amountMicros, interval: amountMicros === null ? 'none' : 'monthly', recipients: { kind: 'all' } });
const overview = {
  each: { aiReplies: { signedIn: 30, guest: 10, windowHours: 5 }, computers: money(5_000_000), instant: money(null), files: 1024 ** 3, appUses: 2_000_000 },
  together: [
    { key: 'apps', limit: 10_000_000, used: 6_100_000 },
    { key: 'computers', limit: null, used: 0 },
    { key: 'voice', limit: 0, used: 0 },
    { key: 'gifts', limit: 1_000_000, used: 999_999 },
  ],
  stats: { appUses: { count: 2, of: 140, period: 'last month', most: 'under_a_third' } },
};

const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });

beforeEach(() => {
  fetchMock.mockReset();
  replacePage.mockReset();
  fetchMock.mockImplementation((url: string) => ok(url === '/api/admin/limits' ? overview : {}));
});

describe('Limits page', () => {
  it('leaves an account-controlled gifts budget alone, even on a click', async () => {
    fetchMock.mockImplementation(() => ok({ ...overview, together: overview.together.map((row) => ({ ...row, accountBudget: row.key === 'gifts' })) }));
    render(<LimitsPage />);
    const button = await screen.findByRole('button', { name: 'Gifts and extra: 99% used' });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('uses Arabic labels and right-to-left layout without changing the stored units', async () => {
    const language = jest.spyOn(window.navigator, 'language', 'get').mockReturnValue('ar-SA');
    try {
      render(<LimitsPage />);
      const button = await screen.findByRole('button', { name: 'تعديل التطبيقات: استُخدم 61٪' });
      expect(screen.getByTestId('limits-page').dir).toBe('rtl');
      fireEvent.click(button);
      const field = await screen.findByRole('textbox', { name: 'التطبيقات للجميع' });
      expect(Number((field as HTMLInputElement).value)).toBe(10);
      fireEvent.click(screen.getByRole('button', { name: 'حفظ' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      language.mockRestore();
    }
  });

  it('shows what each person gets as saved, and what everyone shares as a part used', async () => {
    render(<LimitsPage />);
    expect(await screen.findByRole('button', { name: 'Change AI replies: 30 every 5 hours' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Change Computer time: $5 a month' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Change Files: 1 GB' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Change App uses: $2 a month' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Change Instant Apps: Not set' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Change Apps: 61% used' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Change Computers: Not set' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Change Voice: Set to 0' })).toBeTruthy();
    // Never 100% while something is left
    expect(screen.getByRole('button', { name: 'Change Gifts and extra: 99% used' })).toBeTruthy();
    expect(screen.getByTestId('limits-safety').getAttribute('href')).toBe('/admin/limits/safety');
  });

  it('says how many ran out, and saves the typed amount where it has always been kept', async () => {
    render(<LimitsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change App uses: $2 a month' }));
    const sheet = await screen.findByRole('dialog');
    const about = document.getElementById(sheet.getAttribute('aria-describedby') as string)?.textContent as string;
    expect(within(sheet).getAllByText(about)).toHaveLength(1);
    expect(within(sheet).getByTestId('limits-ran-out').textContent).toContain('2 of 140 people ran out last month. Most used less than a third.');
    fireEvent.change(within(sheet).getByRole('textbox', { name: 'App uses for each person' }), { target: { value: '3.50' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/admin/meter-settings', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ appUseMemberCeilingMicros: 3_500_000 }) })));
  });

  it('saves files and the shared voice minutes in their own units, and nothing while the box is not a figure', async () => {
    render(<LimitsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change Files: 1 GB' }));
    let sheet = await screen.findByRole('dialog');
    const box = within(sheet).getByRole('textbox', { name: 'Files for each person' });
    fireEvent.change(box, { target: { value: '' } });
    expect((within(sheet).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(box, { target: { value: '2' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/admin/workbench', expect.objectContaining({ body: JSON.stringify({ maxKeptBytesPerPerson: 2 * 1024 ** 3 }) })));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'Change Voice: Set to 0' }));
    sheet = await screen.findByRole('dialog');
    fireEvent.change(within(sheet).getByRole('textbox', { name: 'Voice, everyone together' }), { target: { value: '90' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/admin/meter-settings', expect.objectContaining({ body: JSON.stringify({ speechCeilingSeconds: 5400 }) })));
  });

  it('refuses a small negative figure instead of rounding it to nothing', async () => {
    render(<LimitsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change Voice: Set to 0' }));
    const sheet = await screen.findByRole('dialog');
    fireEvent.change(within(sheet).getByRole('textbox', { name: 'Voice, everyone together' }), { target: { value: '-0.001' } });
    expect((within(sheet).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('opens the replies and computer editors in Arabic on an Arabic page', async () => {
    const language = jest.spyOn(window.navigator, 'language', 'get').mockReturnValue('ar-SA');
    try {
      render(<LimitsPage />);
      fireEvent.click(await screen.findByRole('button', { name: 'تعديل ردود الذكاء الاصطناعي: 30 كل 5 ساعات' }));
      let sheet = await screen.findByRole('dialog');
      expect(within(sheet).getByRole('textbox', { name: 'ردود الأعضاء المسجلين' })).toBeTruthy();
      expect(sheet.textContent).toContain('من يحصل على ماذا');
      expect(sheet.textContent).not.toMatch(/Signed-in|Guests|Who gets what|Window, in hours/);
      fireEvent.click(within(sheet).getByRole('button', { name: 'إلغاء' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

      fireEvent.click(screen.getByRole('button', { name: /^تعديل وقت الكمبيوتر/ }));
      sheet = await screen.findByRole('dialog');
      expect(within(sheet).getByRole('textbox', { name: 'المبلغ' })).toBeTruthy();
      expect(sheet.textContent).toContain('أجهزة الكمبيوتر للجميع');
      expect(sheet.textContent).not.toMatch(/How much|How often|Every month|Starts|Who gets what/);
    } finally {
      language.mockRestore();
    }
  });

  it('a voice limit of a few seconds does not read as 0, and the computers budget cannot be set to 0', async () => {
    fetchMock.mockImplementation((url: string) => ok(url === '/api/admin/limits' ? { ...overview, together: overview.together.map((row) => (row.key === 'voice' ? { ...row, limit: 15 } : row.key === 'computers' ? { ...row, limit: 5_000_000 } : row)) } : {}));
    render(<LimitsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change Computers: 0% used' }));
    let sheet = await screen.findByRole('dialog');
    fireEvent.change(within(sheet).getByRole('textbox', { name: 'Computers, everyone together' }), { target: { value: '0' } });
    expect(within(sheet).getByRole('alert').textContent).toBe('The budget must be above 0.');
    expect((within(sheet).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'Change Voice: 0% used' }));
    sheet = await screen.findByRole('dialog');
    const box = within(sheet).getByRole('textbox', { name: 'Voice, everyone together' }) as HTMLInputElement;
    expect(box.value).toBe('0.25');
    fireEvent.change(box, { target: { value: '0' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/admin/meter-settings', expect.objectContaining({ body: JSON.stringify({ speechCeilingSeconds: 0 }) })));
  });

  it('saving a box nobody changed writes nothing, so a rounded figure never moves the limit', async () => {
    render(<LimitsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change Files: 1 GB' }));
    const sheet = await screen.findByRole('dialog');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(fetchMock).not.toHaveBeenCalledWith('/api/admin/workbench', expect.anything());
  });

  it('a save that finishes late neither closes the sheet opened since nor puts figures over what is typed there', async () => {
    let answer: (value: unknown) => void = () => undefined;
    let reads = 0;
    fetchMock.mockImplementation((url: string) => {
      if (url === '/api/admin/meter-settings') return new Promise((resolve) => { answer = resolve; });
      if (url !== '/api/admin/limits') return ok({});
      reads += 1;
      return ok(JSON.parse(JSON.stringify(reads === 1 ? overview : { ...overview, each: { ...overview.each, files: 2 * 1024 ** 3 } })));
    });
    render(<LimitsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change App uses: $2 a month' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'App uses for each person' }), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    fireEvent.click(await screen.findByRole('button', { name: 'Change Computer time: $5 a month' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Amount' }), { target: { value: '7' } });
    answer({ ok: true, status: 200, json: () => Promise.resolve({}) });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Change Files: 2 GB', hidden: true })).toBeTruthy());
    expect((screen.getByRole('textbox', { name: 'Amount' }) as HTMLInputElement).value).toBe('7');
  });

  it('sends someone who may not see it away', async () => {
    fetchMock.mockImplementation(() => Promise.resolve({ ok: false, status: 403, json: () => Promise.resolve({ error: 'Unauthorized' }) }));
    render(<LimitsPage />);
    await waitFor(() => expect(replacePage).toHaveBeenCalledWith('/admin'));
  });
});
