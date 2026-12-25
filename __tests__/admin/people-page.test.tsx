/** @jest-environment jsdom */

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

/** The People page: the list of who was stopped, one person's limits, "Say no" and "Give extra". */

const fetchMock = jest.fn();
const replacePage = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));
jest.mock('@/components/ui/toast', () => ({ useToast: () => ({ addToast: jest.fn() }) }));
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('@/app/admin/orbit-frame-context', () => ({ useReplacePage: () => replacePage }));

import PeoplePage from '@/app/admin/people/page';
import { endOf } from '@/app/admin/people/give-extra';

const at = new Date().toISOString();
const list = { people: [{ id: 'lina', name: 'Lina H', woka: [], stop: { kind: 'replies', at }, askedAt: at, extraUntil: null }], counts: { stopped: 1, extra: 0 }, more: false };
const person = { id: 'lina', name: 'Lina H', woka: [], joined: '2026-10-03T00:00:00.000Z', bricks: 2, stop: { kind: 'replies', at }, askedAt: at, used: { replies: 1, computer: 0.42, files: null, apps: 0.09 }, given: [], windowHours: 5 };

const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation((url: string) => ok(url.startsWith('/api/admin/people?') ? list : url === '/api/admin/people/lina' ? person : {}));
});

const open = async () => {
  render(<PeoplePage />);
  fireEvent.click(await screen.findByTestId('people-row'));
  await screen.findByTestId('people-panel');
};

describe('People page', () => {
  it('lists who was stopped, why, and who is waiting', async () => {
    render(<PeoplePage />);
    const row = await screen.findByTestId('people-row');
    expect(row.textContent).toContain('AI replies ran out');
    expect(row.textContent).toContain('Waiting for you');
    expect(screen.getByText('1 was stopped by a limit this week')).toBeTruthy();
  });

  it('shows one person’s limits, leaving out a limit that is not set', async () => {
    await open();
    expect(screen.getAllByTestId('people-bar').map((bar) => bar.textContent)).toEqual(['AI repliesAll used', 'Computer time42%', 'App uses9%']);
    expect(screen.getByText('No extra given yet')).toBeTruthy();
  });

  it('"Say no" answers the ask', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Say no' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/admin/people/lina/say-no', expect.objectContaining({ method: 'POST' })));
  });

  it('"Give extra" sends the typed amount, the limit that stopped them and the day it ends', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Give extra' }));
    expect(screen.getByRole('heading', { name: 'Give Lina extra' })).toBeTruthy();
    expect(screen.getByText('more every 5 hours')).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText('Type an amount'), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: 'Give extra' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/admin/people/lina/extra', expect.objectContaining({ method: 'POST' })));
    const body = JSON.parse((fetchMock.mock.calls.find(([url]) => url === '/api/admin/people/lina/extra')![1] as { body: string }).body);
    expect(body).toMatchObject({ what: 'replies', amount: '20', endsAt: endOf('month', '') });
  });

  it('ends on the last second of this month or the next, or of the day picked', () => {
    const now = new Date('2026-12-25T10:00:00.000Z');
    expect(endOf('month', '', now)).toBe('2026-12-31T23:59:59.000Z');
    expect(endOf('next', '', now)).toBe('2027-01-31T23:59:59.000Z');
    expect(endOf('day', '2027-01-05', now)).toBe('2027-01-05T23:59:59.000Z');
    expect(endOf('day', '2026-12-01', now)).toBeNull();
  });
});
