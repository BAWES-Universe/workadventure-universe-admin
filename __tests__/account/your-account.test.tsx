/** @jest-environment jsdom */

import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { YourAccount } from '@/app/admin/components/your-account';
import LeavingPage from '@/app/admin/components/leaving-page';
import { accountCopy } from '@/app/admin/components/account-copy';

const account = { file: 'none', fileSize: null as number | null, fileUntil: null as string | null, blocked: [] as unknown[], undoDays: 15, language: null as string | null, administrator: false, signInHost: 'sign-in.example' };
let state = { ...account };
const asked: { url: string; method: string; body: Record<string, unknown> }[] = [];
let answers: Record<string, { status: number; body: unknown }> = {};

jest.mock('@/lib/client-auth', () => ({
  authenticatedFetch: jest.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    asked.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : {} });
    const answer = answers[`${method} ${url}`] ?? { status: 200, body: url === '/api/me/account' ? state : {} };
    return { ok: answer.status < 400, status: answer.status, json: async () => answer.body } as unknown as Response;
  }),
  clearClientSession: jest.fn(),
}));
jest.mock('next/link', () => ({ __esModule: true, default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));

const popup = { location: { href: '' }, close: jest.fn() };
const answerFromWindow = (purpose: string, origin = window.location.origin) =>
  act(async () => {
    window.dispatchEvent(new MessageEvent('message', { origin, data: { type: 'universe-account-confirmed', purpose, proof: 'p'.repeat(43) } }));
  });

async function signInAgain(row: string) {
  fireEvent.click(await screen.findByText(row));
  fireEvent.click(await screen.findByRole('button', { name: 'Sign in again' }));
  await waitFor(() => expect(popup.location.href).toBe('https://sign-in.example/again'));
}

beforeEach(() => {
  state = { ...account };
  asked.length = 0;
  popup.location.href = '';
  answers = { 'POST /api/me/account/confirm': { status: 200, body: { url: 'https://sign-in.example/again' } } };
  window.open = jest.fn(() => popup as unknown as Window);
});

describe('Download my data and Delete my account', () => {
  it('makes a file only after signing in again, and takes no proof from another site or for another step', async () => {
    render(<YourAccount />);
    await signInAgain('Download my data');
    expect(asked.find((one) => one.url === '/api/me/account/confirm')!.body).toEqual({ purpose: 'file' });
    await answerFromWindow('file', 'https://elsewhere.example');
    await answerFromWindow('delete');
    expect(screen.queryByRole('button', { name: 'Make my file' })).toBeNull();
    await answerFromWindow('file');
    fireEvent.click(screen.getByRole('button', { name: 'Make my file' }));
    await screen.findByText(accountCopy('en').t.fileMaking);
    expect(asked.find((one) => one.url === '/api/me/account/file')!.body).toEqual({ proof: 'p'.repeat(43) });
  });

  it('downloads a ready file from the delete sheet instead of making it again, and says when one is being made', async () => {
    state = { ...account, file: 'ready', fileSize: 10, fileUntil: '2027-01-08T00:00:00.000Z' };
    const { unmount } = render(<YourAccount />);
    await signInAgain('Delete my account');
    await answerFromWindow('delete');
    fireEvent.click(screen.getByRole('button', { name: 'Download my data first' }));
    fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
    await waitFor(() => expect(asked.filter((one) => one.url === '/api/me/account/confirm').at(-1)!.body).toEqual({ purpose: 'download' }));
    unmount();

    state = { ...account, file: 'making' };
    popup.location.href = '';
    render(<YourAccount />);
    await signInAgain('Delete my account');
    await answerFromWindow('delete');
    expect(screen.queryByRole('button', { name: 'Download my data first' })).toBeNull();
    expect(screen.getByRole('status').textContent).toBe(accountCopy('en').t.fileMaking);
  });

  it('keeps Delete off until the person says what happens to their messages', async () => {
    answers['POST /api/me/account/deletion'] = { status: 200, body: { goneOn: '2027-01-08T00:00:00.000Z' } };
    render(<YourAccount />);
    await signInAgain('Delete my account');
    await answerFromWindow('delete');
    const remove = screen.getByRole('button', { name: 'Delete my account' }) as HTMLButtonElement;
    expect(remove.disabled).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: /Erase them/ }));
    fireEvent.click(remove);
    await screen.findByText('Your account will be deleted on 8 January');
    expect(asked.find((one) => one.url === '/api/me/account/deletion')!.body).toEqual({ proof: 'p'.repeat(43), messages: 'erase' });
  });

  it('shows what has to be handed over first, saying which Brick can only be deleted', async () => {
    state.blocked = [{ id: 'u1', kind: 'universe', name: 'Coffee', people: 5 }, { id: 'b1', kind: 'brick', name: 'Juno', people: 1, computer: true }];
    render(<YourAccount />);
    await signInAgain('Delete my account');
    await answerFromWindow('delete');
    expect(screen.getByText('Coffee').closest('a')!.getAttribute('href')).toBe('/admin/universes/u1');
    expect(screen.getByText('Juno').closest('a')!.getAttribute('href')).toBe('/admin/bots/b1');
    expect(screen.getByText(/can only be deleted/)).toBeTruthy();
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it('tells an administrator why the account stays, without asking them to sign in', async () => {
    state.administrator = true;
    render(<YourAccount />);
    fireEvent.click(await screen.findByText('Delete my account'));
    expect(await screen.findByText('This account is an Orbit administrator')).toBeTruthy();
    expect(window.open).not.toHaveBeenCalled();
  });

  it('asks for the sign-in again when it ran out', async () => {
    answers['POST /api/me/account/file'] = { status: 403, body: { code: 'sign_in_again' } };
    render(<YourAccount />);
    await signInAgain('Download my data');
    await answerFromWindow('file');
    fireEvent.click(screen.getByRole('button', { name: 'Make my file' }));
    expect(await screen.findByRole('button', { name: 'Sign in again' })).toBeTruthy();
  });

  it('takes the proof from the address when the sign-in came back in the same tab, and removes it', async () => {
    window.history.replaceState(null, '', `/admin/you#confirmed=${'q'.repeat(43)}&purpose=file`);
    render(<YourAccount />);
    expect(await screen.findByRole('button', { name: 'Make my file' })).toBeTruthy();
    expect(window.location.hash).toBe('');
  });

  it('reads right to left in Arabic', async () => {
    state.language = 'ar-SA';
    render(<YourAccount />);
    expect(await screen.findByText('حذف حسابي')).toBeTruthy();
    expect(screen.getByTestId('your-account').getAttribute('dir')).toBe('rtl');
  });
});

describe('the leaving page', () => {
  it('keeps the account only on a tap', async () => {
    answers['DELETE /api/me/account/deletion'] = { status: 500, body: {} };
    render(<LeavingPage dueAt="2027-01-06T00:00:00.000Z" />);
    expect(await screen.findByText('Your account will be deleted on 6 January')).toBeTruthy();
    expect(asked.map((one) => one.method)).toEqual(['GET']);
    fireEvent.click(screen.getByRole('button', { name: 'Keep my account' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(asked.at(-1)).toMatchObject({ url: '/api/me/account/deletion', method: 'DELETE' });
  });
});
