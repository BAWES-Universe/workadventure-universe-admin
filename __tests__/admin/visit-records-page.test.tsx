/** @jest-environment jsdom */

import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';

/** Admin → Visit records: saving a number that would delete records now asks first, with how many. */
const fetchMock = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));
const replace = jest.fn();
jest.mock('@/app/admin/orbit-frame-context', () => ({ useReplacePage: () => replace }));

import VisitRecordsPage from '@/app/admin/visit-records/page';

const ok = (body: unknown, status = 200) => Promise.resolve({ ok: status < 400, status, json: async () => body });
const range = { min: 1, max: 3650 };
let wouldDelete = 0;
const writes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([, init]) => JSON.parse(init.body));

beforeEach(() => {
  wouldDelete = 0;
  replace.mockReset();
  fetchMock.mockReset();
  fetchMock.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
    if (init?.method === 'PUT') return ok({ ...JSON.parse(init.body as string), range });
    return ok({ keepDays: null, range, wouldDelete: url.includes('preview') ? wouldDelete : undefined });
  });
});

async function type(value: string) {
  render(<VisitRecordsPage />);
  const input = await screen.findByLabelText('Delete visit records after (days)');
  fireEvent.change(input, { target: { value } });
}
const press = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
};

it('starts with every record kept and nothing to save', async () => {
  render(<VisitRecordsPage />);
  expect((await screen.findByTestId('visit-records-now')).textContent).toBe('Now: every record is kept.');
  expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
});

it('saves straight away when nothing would be deleted', async () => {
  await type('90');
  await press('Save');
  expect(writes()).toEqual([{ keepDays: 90 }]);
  expect(screen.getByTestId('visit-records-now').textContent).toBe('Now: records are deleted after 90 days.');
});

it('asks before deleting, and saves nothing on Cancel', async () => {
  wouldDelete = 12;
  await type('30');
  await press('Save');
  expect(screen.getByRole('alertdialog').textContent).toContain('Delete 12 old visit records?');
  await press('Cancel');
  expect(writes()).toEqual([]);
  await press('Save');
  await press('Delete and save');
  expect(writes()).toEqual([{ keepDays: 30 }]);
});

it('does not save a number outside the range or a word', async () => {
  for (const value of ['0', '4000', 'ten', '1.5']) {
    await type(value);
    expect(screen.getAllByText('Type a whole number from 1 to 3,650.').length).toBeGreaterThan(0);
    expect((screen.getAllByRole('button', { name: 'Save' }).at(-1) as HTMLButtonElement).disabled).toBe(true);
    document.body.innerHTML = '';
  }
});

it('says why when saving fails', async () => {
  await type('90');
  fetchMock.mockImplementationOnce(() => ok({ error: 'Internal server error' }, 500));
  await press('Save');
  expect(screen.getByRole('alert').textContent).toBe('Internal server error');
});
