/** @jest-environment jsdom */
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MoreGrants } from '@/app/admin/ai-providers/grants/more-grants';

const mockFetch = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => mockFetch(...args) }));

const requestedAt = '2026-12-19T03:05:00.000Z';
const expiresAt = '2027-01-01T00:00:00.000Z';
const pending = { id: 'req', personId: 'person', name: 'Sam', woka: [], product: 'instant', requestedAt };
const reply = (body: unknown, status = 200) => ({ ok: status === 200, status, json: async () => body });
const give = (who: string) => 'Give ' + who + ' one more month’s worth';
const saved = jest.fn();
const writes = () => mockFetch.mock.calls
  .filter(([, init]) => init.method === 'POST')
  .map(([, init]) => JSON.parse(init.body));

beforeEach(() => {
  saved.mockReset();
  mockFetch.mockReset().mockImplementation((url: string, init: RequestInit) => {
    if (url.includes('/find?')) return reply({ results: [{ id: 'picked', name: 'Rami', woka: [] }] });
    if (init.method === 'GET') return reply({ requests: writes().length ? [] : [pending] });
    return reply({ given: 1, duplicate: false, expiresAt });
  });
});

it.each([['give', give('Sam')], ['everyone', give('everyone')], ['later', 'Not now']])(
  'answers a pending request with one tap on %s and no typed amount',
  async (action, label) => {
    render(<MoreGrants onSaved={saved} />);
    const row = await screen.findByRole('listitem');
    expect(row).toHaveTextContent('Sam · Web searches');
    expect(row.querySelector('time')).toHaveAttribute('datetime', requestedAt);
    fireEvent.click(within(row).getByRole('button', { name: label }));
    await screen.findByText('No requests waiting.');
    expect(writes()).toEqual([{ product: 'instant', requestId: 'req', action, commandId: expect.any(String) }]);
    if (action === 'later') {
      expect(saved).not.toHaveBeenCalled();
      expect(screen.getByRole('status')).toHaveTextContent('Request closed.');
    } else {
      expect(saved).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('status')).toHaveTextContent('Web searches given to 1 person. Available until');
    }
  },
);

it('gives an extra month to a chosen person without an open request or an amount field', async () => {
  render(<MoreGrants onSaved={saved} />);
  const panel = screen.getByRole('group', { name: 'Give extra any time' });
  fireEvent.click(within(panel).getByRole('button', { name: 'Goals and tasks' }));
  fireEvent.click(within(panel).getByRole('button', { name: 'Choose a person' }));
  fireEvent.click(await within(panel).findByRole('button', { name: /Rami/ }));
  fireEvent.click(within(panel).getByRole('button', { name: give('Rami') }));
  await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
  expect(writes()).toEqual([{ product: 'goals', action: 'give', personId: 'picked', commandId: expect.any(String) }]);
});

it('blocks a second tap and retries only the same everyone command after a lost reply', async () => {
  mockFetch.mockResolvedValueOnce(reply({ requests: [] }))
    .mockRejectedValueOnce(new Error('connection lost'))
    .mockResolvedValueOnce(reply({ duplicate: true, given: 0, expiresAt }));
  render(<MoreGrants onSaved={saved} />);
  await screen.findByText('No requests waiting.');
  const everyone = screen.getByRole('button', { name: give('everyone') });
  fireEvent.click(everyone);
  fireEvent.click(everyone);
  const again = await screen.findByRole('button', { name: 'Try again' });
  expect(writes()).toHaveLength(1);
  expect(everyone).toBeDisabled();
  expect(saved).not.toHaveBeenCalled();
  fireEvent.click(again);
  await screen.findByText('This gift was already recorded.');
  expect(writes()).toEqual([
    { product: 'apps', action: 'everyone', commandId: expect.any(String) },
    writes()[0],
  ]);
  expect(saved).toHaveBeenCalledTimes(1);
});

it('keeps the request open and shows a refusal without claiming a gift', async () => {
  mockFetch.mockResolvedValueOnce(reply({ requests: [pending] })).mockResolvedValueOnce(reply({ error: 'Budget exhausted.' }, 409))
    .mockResolvedValueOnce(reply({ requests: [pending] }));
  render(<MoreGrants onSaved={saved} />);
  fireEvent.click(await screen.findByRole('button', { name: give('Sam') }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Budget exhausted.');
  expect(screen.getByRole('listitem')).toHaveTextContent('Sam');
  expect(saved).not.toHaveBeenCalled();
});

it('never claims to have given more when a different admin already answered the request', async () => {
  mockFetch.mockResolvedValueOnce(reply({ requests: [pending] }))
    .mockResolvedValueOnce(reply({ duplicate: true, given: 0, expiresAt: null }));
  render(<MoreGrants onSaved={saved} />);
  fireEvent.click(await screen.findByRole('button', { name: give('Sam') }));
  expect(await screen.findByText('This request was already answered.')).toBeInTheDocument();
  expect(screen.queryByText(/gift was already recorded/i)).toBeNull();
});

it.each([
  [{ shared: true, told: true }, 'Raise it and they’re told.'],
  [{ shared: true }, 'Raise it, then answer here.'],
])('with the shared limit used up (%j) offers Limits, not a gift, and says who hears by themselves', async (state, words) => {
  mockFetch.mockReset().mockResolvedValue(reply({ requests: [{ ...pending, product: 'apps', ...state }] }));
  render(<MoreGrants onSaved={saved} />);
  const row = await screen.findByRole('listitem');
  expect(row).toHaveTextContent('so giving more would change nothing. ' + words);
  expect(within(row).getByRole('link', { name: 'Open Limits' })).toBeInTheDocument();
  expect(within(row).queryByRole('button', { name: give('Sam') })).not.toBeInTheDocument();
});
