/** @jest-environment jsdom */
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import BotApps from '@/app/admin/bots/[id]/mcp-servers/page';

const request = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => request(...args) }));
jest.mock('next/navigation', () => {
  const router = { push: jest.fn() };
  return { useRouter: () => router };
});

const path = '/api/bots/synthetic/mcp-servers';
const seed = { id: 'one', name: 'Amber', serverUrl: 'https://one.example.test', enabled: true, authType: 'bearer' };
const rows = [{ ...seed, mapApp: true, connectionId: 'first' }, { ...seed, id: 'two', name: 'Ice', connectionId: 'shared' }];
const calls = (method: string) => request.mock.calls.filter(([, init]) => init?.method === method);

beforeEach(() => {
  request.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    const data = url === '/api/auth/me' ? { id: 'member' }
      : url.includes('/directory') ? { apps: [{ key: 'rain', name: 'Rain', actions: 1, connectionId: 'personal' }], nextCursor: null }
      : url.includes('/oauth-discover') ? { discovered: false }
      : init?.method === 'POST' ? { id: 'three' } : rows;
    return { ok: true, status: 200, json: async () => data };
  });
});

it.each([
  ['en-US', 'Apps', 'Custom Apps you add here belong to this Brick only.', 'Add a custom App', 'App URL'],
  ['ar-SA', 'التطبيقات', 'التطبيقات المخصصة التي تضيفها هنا تخص هذا Brick وحده.', 'إضافة تطبيق مخصص', 'رابط التطبيق'],
])('shows the Apps heading, scope and custom link in %s', async (language, title, scope, add, label) => {
  const prior = document.documentElement.lang;
  document.documentElement.lang = language;
  try {
    render(<BotApps params={Promise.resolve({ id: 'synthetic' })} />);
    expect(await screen.findByRole('heading', { name: title })).toBeInTheDocument();
    expect(screen.getByText(scope)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: add }));
    expect(within(await screen.findByRole('dialog')).getByLabelText(label)).toBeInTheDocument();
  } finally {
    document.documentElement.lang = prior;
  }
});

it('keeps the live directory read-only and edits only this bot’s own App without copying saved credentials', async () => {
  render(<BotApps params={Promise.resolve({ id: 'synthetic' })} />);
  await screen.findByText('Rain');
  expect(screen.getAllByRole('button', { name: 'Edit' })).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  const dialog = within(screen.getByRole('dialog'));
  fireEvent.change(dialog.getByLabelText('Name'), { target: { value: 'Cedar' } });
  fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(calls('PATCH')).toHaveLength(1));
  expect(calls('PATCH')[0][0]).toBe(path + '/one');
  expect(JSON.parse(calls('PATCH')[0][1].body)).toEqual({ name: 'Cedar' });
  expect(calls('POST')).toHaveLength(0);
});

it('discards a key when the URL changes and never sends a personal connection ID to a map bot', async () => {
  render(<BotApps params={Promise.resolve({ id: 'synthetic' })} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Add a custom App' }));
  const dialog = within(screen.getByRole('dialog'));
  const address = dialog.getByLabelText('App URL');
  fireEvent.change(address, { target: { value: 'https://one.example.test' } });
  fireEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  fireEvent.click(await dialog.findByRole('button', { name: 'Key or token' }));
  fireEvent.change(dialog.getByLabelText('Key'), { target: { value: 'private-marker' } });
  fireEvent.change(address, { target: { value: 'https://two.example.test' } });
  expect(dialog.queryByDisplayValue('private-marker')).toBeNull();
  fireEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  fireEvent.click(await dialog.findByRole('button', { name: 'No sign-in' }));
  fireEvent.change(dialog.getByLabelText('Name'), { target: { value: 'New' } });
  fireEvent.click(dialog.getByRole('button', { name: 'Add App' }));
  await waitFor(() => expect(calls('POST')).toHaveLength(1));
  expect(calls('POST')[0][0]).toBe(path);
  const body = JSON.parse(calls('POST')[0][1].body);
  expect(body).toMatchObject({ name: 'New', authType: 'none', serverUrl: 'https://two.example.test', requestKey: expect.any(String) });
  expect(body).not.toHaveProperty('connectionId');
  expect(JSON.stringify(body)).not.toContain('private-marker');
});

it('asks for the first add again when its answer never came, then saves what was changed since', async () => {
  render(<BotApps params={Promise.resolve({ id: 'synthetic' })} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Add a custom App' }));
  const dialog = within(screen.getByRole('dialog'));
  fireEvent.change(dialog.getByLabelText('App URL'), { target: { value: 'https://two.example.test' } });
  fireEvent.click(dialog.getByRole('button', { name: 'Continue' }));
  fireEvent.click(await dialog.findByRole('button', { name: 'Key or token' }));
  fireEvent.change(dialog.getByLabelText('Key'), { target: { value: 'first-marker' } });
  fireEvent.change(dialog.getByLabelText('Name'), { target: { value: 'New' } });

  const usual = request.getMockImplementation()!;
  let lost = false;
  request.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST' && url === path && !lost) {
      lost = true;
      throw new Error('no answer');
    }
    return usual(url, init);
  });
  fireEvent.click(dialog.getByRole('button', { name: 'Add App' }));
  await waitFor(() => expect(calls('POST')).toHaveLength(1));
  await waitFor(() => expect(dialog.getByRole('button', { name: 'Add App' })).toBeEnabled());

  fireEvent.change(dialog.getByLabelText('Key'), { target: { value: 'second-marker' } });
  fireEvent.click(dialog.getByRole('button', { name: 'Add App' }));
  await waitFor(() => expect(calls('PATCH')).toHaveLength(1));
  // The same add as the first, so it is saved once; the new key goes onto it
  expect(calls('POST')).toHaveLength(2);
  expect(calls('POST')[1][1].body).toBe(calls('POST')[0][1].body);
  expect(calls('PATCH')[0][0]).toBe(path + '/three');
  const change = JSON.parse(calls('PATCH')[0][1].body);
  expect(JSON.stringify(change)).toContain('second-marker');
  expect(change).not.toHaveProperty('requestKey');
});
