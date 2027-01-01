/** @jest-environment jsdom */

/** When the page of an emailed invitation tells the game that it looked it up (game #2476). */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import OpenEmailInvitationPage from '@/app/admin/invitations/email/page';

const router = { replace: jest.fn() };
jest.mock('next/navigation', () => ({ useRouter: () => router }));

const fetchMock = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));

const lookedUp = jest.fn();
jest.mock('@/app/admin/components/orbit-bridge', () => ({ emailInvitationLookedUp: (...args: unknown[]) => lookedUp(...args) }));

const answer = (ok: boolean, body: Record<string, unknown>) => ({ ok, json: async () => body });

function open(hash = '#t=a-token') {
  window.history.replaceState(null, '', `/admin/invitations/email${hash}`);
  return render(<OpenEmailInvitationPage />);
}

beforeEach(() => jest.resetAllMocks());

it('says nothing while the lookup runs, then says so once as the invitation opens', async () => {
  let finish: (value: unknown) => void = () => {};
  fetchMock.mockReturnValue(new Promise((resolve) => (finish = resolve)));
  open();
  await act(async () => {});
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(lookedUp).not.toHaveBeenCalled();

  await act(async () => finish(answer(true, { id: 'invitation-1' })));
  expect(router.replace).toHaveBeenCalledWith('/admin/invitations/invitation-1');
  expect(lookedUp).toHaveBeenCalledTimes(1);
  // Nothing of the link goes with it
  expect(lookedUp).toHaveBeenCalledWith();
});

it.each([
  ['This invitation has expired', { why: 'expired' }],
  ['This link no longer works', { why: 'gone' }],
  ['This invitation is for another address', { why: 'other_address', email: 'noor@example.test' }],
  ['Confirm your address first', { why: 'unverified', email: 'noor@example.test' }],
])('says so for an answer that is final: %s', async (title, body) => {
  fetchMock.mockResolvedValue(answer(false, body));
  open();
  await screen.findByText(title);
  expect(lookedUp).toHaveBeenCalledTimes(1);
});

it.each([
  ['the server failed', () => fetchMock.mockResolvedValueOnce(answer(false, { error: 'Internal error' }))],
  ['nothing answered', () => fetchMock.mockRejectedValueOnce(new Error('offline'))],
])('does not say so when %s, until trying again works', async (_what, fail) => {
  fail();
  open();
  const retry = await screen.findByRole('button', { name: /try again/i });
  expect(lookedUp).not.toHaveBeenCalled();

  fetchMock.mockResolvedValue(answer(true, { id: 'invitation-1' }));
  fireEvent.click(retry);
  await waitFor(() => expect(router.replace).toHaveBeenCalled());
  expect(lookedUp).toHaveBeenCalledTimes(1);
});

it('does not say so without a link, or for a page that was left before the answer came', async () => {
  open('');
  await screen.findByText('Open the link from your email');
  expect(fetchMock).not.toHaveBeenCalled();

  let finish: (value: unknown) => void = () => {};
  fetchMock.mockReturnValue(new Promise((resolve) => (finish = resolve)));
  open().unmount();
  await act(async () => finish(answer(true, { id: 'invitation-1' })));
  expect(lookedUp).not.toHaveBeenCalled();
  expect(router.replace).not.toHaveBeenCalled();
});
