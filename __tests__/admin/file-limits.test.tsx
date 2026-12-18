/** @jest-environment jsdom */
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { FileLimitsPanel } from '@/app/admin/components/file-limits';
import { FILE_DEFAULTS } from '@/lib/file-limit-values';

const fetchMock = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));
beforeEach(() => {
  fetchMock.mockReset().mockImplementation(async (_path: string, init: RequestInit) => {
    const patch = JSON.parse(String(init.body ?? '{}'));
    return { ok: true, json: async () => ({ values: { ...FILE_DEFAULTS, ...(patch.key && { [patch.key]: patch.value }) } }) };
  });
});
afterEach(() => { document.documentElement.lang = ''; });

it('warns above default, blocks above transport, confirms only a saved response', async () => {
  render(<FileLimitsPanel />);
  fireEvent.click(screen.getByRole('button', { name: /File sizes/ }));
  const input = await screen.findByRole('spinbutton');
  expect(input.getAttribute('value')).toBe('20');
  const save = screen.getByRole('button', { name: 'Save' });
  fireEvent.change(input, { target: { value: '51' } });
  expect(save.hasAttribute('disabled')).toBe(true);
  fireEvent.change(input, { target: { value: '30' } });
  expect(screen.getByRole('alert').textContent).toMatch(/still save/);
  fireEvent.click(save);
  await screen.findByText('Saved');
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ key: 'personFileMb', value: 30 });
  fireEvent.click(screen.getByRole('button', { name: /To a Brick/ }));
  expect(input.getAttribute('value')).toBe('10');
  fireEvent.click(screen.getByRole('button', { name: 'Previews' }));
  expect(input.getAttribute('value')).toBe('10');
  fireEvent.click(screen.getByRole('button', { name: /Text and code/ }));
  expect(input.getAttribute('value')).toBe('1');
});

it('retries a failed settings read in Arabic without assuming a default or making a write', async () => {
  document.documentElement.lang = 'ar-SA';
  fetchMock.mockResolvedValueOnce({ ok: false });
  render(<FileLimitsPanel />);
  fireEvent.click(screen.getByRole('button', { name: /أحجام الملفات/ }));
  const retry = await screen.findByRole('button', { name: /أعد المحاولة/ });
  expect(screen.queryByRole('spinbutton')).toBeNull();
  expect(retry.closest('section')?.dir).toBe('rtl');
  fireEvent.click(retry);
  await screen.findByRole('spinbutton');
  expect(fetchMock.mock.calls.every(c => !c[1].method)).toBe(true);
});
