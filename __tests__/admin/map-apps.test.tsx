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
  const address = dialog.getByLabelText('MCP server URL');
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
