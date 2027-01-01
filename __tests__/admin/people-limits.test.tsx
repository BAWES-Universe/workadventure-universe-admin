/** @jest-environment jsdom */
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { PeopleLimits } from '@/app/admin/components/people-limits';

const fetchMock = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));

const people = [{ id: '1', name: 'Amber' }, { id: '2', name: 'Blue' }];
const detail = {
  sources: { chat: 'standard', apps: 'standard', computer: 'standard' },
  waiting: [], requests: [], bricks: [], chat: {}, goalsShare: 30, shareSteps: 18, countedSteps: 5, usualWithExtra: 60,
  apps: { kind: 'monthly', totalMicros: 2_000_000, availableMicros: 1_750_000, heldMicros: 240_000, spentMicros: 10_000 },
};

beforeEach(() => {
  fetchMock.mockReset().mockImplementation(async (_path: string, init: RequestInit) => {
    const { id, search } = JSON.parse(String(init.body));
    const result = id ? { ...detail, ...people.find((p) => p.id === id) } : { people: search ? people.slice(1) : people, more: false };
    return { ok: true, json: async () => result };
  });
});
afterEach(() => { document.documentElement.lang = ''; });

it('opens Waiting first, reads only the selected person and searches without putting words in the URL', async () => {
  render(<PeopleLimits share={30} />);
  expect(fetchMock).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /People and limits/ }));
  await screen.findByRole('heading', { name: 'Amber' });
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ tab: 'waiting', search: '', offset: 0 });
  expect(screen.getByRole('link').getAttribute('href')).toBe('#limit-goalsShare');
  expect(screen.getByText('$0.01')).toBeTruthy();
  expect(screen.getByText('$0.24')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Everyone' }));
  await screen.findByRole('heading', { name: 'Amber' });
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Blue' } });
  fireEvent.click(screen.getByRole('button', { name: 'Search people' }));
  await screen.findByRole('heading', { name: 'Blue' });
  expect(screen.queryByText('Amber')).toBeNull();
  for (const [path, init] of fetchMock.mock.calls) {
    expect(path).toBe('/api/admin/people-limits');
    expect(init).toMatchObject({ method: 'POST', cache: 'no-store' });
  }
});

it('keeps Arabic right to left and retries a failed detail read for the same person', async () => {
  document.documentElement.lang = 'ar-SA';
  fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ people }) }).mockResolvedValueOnce({ ok: false });
  const { container } = render(<PeopleLimits share={30} />);
  fireEvent.click(screen.getByRole('button', { name: /الأشخاص والحدود/ }));
  expect(container.querySelector('section')?.getAttribute('dir')).toBe('rtl');
  fireEvent.click(await screen.findByRole('button', { name: /أعد المحاولة/ }));
  await screen.findByRole('heading', { name: 'Amber' });
  expect(screen.getByText('المحجوز')).toBeTruthy();
  expect(screen.getByText('المصروف')).toBeTruthy();
});
