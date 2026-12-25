/** @jest-environment jsdom */

import React from 'react';
import { render, screen } from '@testing-library/react';
import OpenEmailInvitationPage from '@/app/admin/invitations/email/page';

const router = { replace: jest.fn() };
jest.mock('next/navigation', () => ({ useRouter: () => router }));

const fetchMock = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));

const confirmUrl = 'https://auth.example.test/flows/-/default/authentication/?next=%2Fif%2Fflow%2Fverify-email%2F';

async function open(answer: Record<string, unknown>) {
  fetchMock.mockResolvedValue({ ok: false, json: async () => ({ why: 'unverified', email: 'noor@example.test', ...answer }) });
  window.history.replaceState(null, '', '/admin/invitations/email#t=a-token');
  render(<OpenEmailInvitationPage />);
  await screen.findByText('Confirm your address first');
}

describe('an invitation opened by someone whose address is not confirmed', () => {
  it('offers to sign in again and confirm it, in a new tab', async () => {
    await open({ confirmUrl });
    const button = screen.getByRole('link', { name: 'Confirm my address' });
    expect(button.getAttribute('href')).toBe(confirmUrl);
    expect(button.getAttribute('target')).toBe('_blank');
    expect(button.getAttribute('rel')).toBe('noopener noreferrer');
    expect(screen.getByText('Sign in again as noor@example.test. With Google, that’s all it takes. Otherwise we’ll email you a link to open. Then press View invitation in the invitation email again.')).toBeTruthy();
    expect(screen.queryByText('Go to Orbit')).toBeNull();
  });

  it.each([null, undefined, 'javascript:void(0)', '/somewhere'])('keeps the way back to Orbit when the answer has %s', async (value) => {
    await open({ confirmUrl: value });
    expect(screen.queryByRole('link', { name: 'Confirm my address' })).toBeNull();
    expect(screen.getByRole('link', { name: /Go to Orbit/ }).getAttribute('href')).toBe('/admin');
    expect(screen.getByText(/Log out, sign in with Google using that address/)).toBeTruthy();
  });
});
