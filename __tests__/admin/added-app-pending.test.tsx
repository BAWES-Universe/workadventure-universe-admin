/** @jest-environment jsdom */

import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';

/** While a change to an added App or its removal is on its way, the sheet stays as it was sent. */

const fetchMock = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));

import { AddedAppSheet } from '@/app/admin/ai-providers/apps/added-apps';
import type { AddedAppView } from '@/lib/added-apps/admin';

const app = {
  id: 'one',
  key: 'ours-songs',
  name: 'Songs',
  company: 'Studio',
  blurb: 'Songs from a description',
  serverUrl: 'https://mcp.songs.example/mcp',
  access: 'universe',
  hasKey: true,
  actions: [{ name: 'song', title: 'Make a song', description: '', priceMicros: 400_000 }],
} as unknown as AddedAppView;

/** The next request waits until the test answers it */
let answer: (status: number, body?: unknown) => Promise<void>;
const onClose = jest.fn();
const onSaved = jest.fn(async () => undefined);

beforeEach(() => {
  onClose.mockClear();
  onSaved.mockClear();
  fetchMock.mockReset();
  fetchMock.mockImplementation(
    () =>
      new Promise((resolve) => {
        answer = (status, body = {}) =>
          act(async () => {
            resolve({ ok: status < 300, status, json: () => Promise.resolve(body) });
          });
      }),
  );
  render(<AddedAppSheet open app={app} onClose={onClose} onSaved={onSaved} />);
});

const price = () => screen.getByTestId('apps-added-price-song') as HTMLInputElement;
const tap = (testId: string) =>
  act(async () => {
    fireEvent.click(screen.getByTestId(testId));
  });
/** Every way of leaving the sheet: a click outside it, Escape, its close mark and Cancel */
const tryToLeave = async () => {
  // The sheet listens for outside clicks from the next tick on
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  await act(async () => {
    fireEvent.pointerDown(document.querySelector('.fixed.inset-0[data-state="open"]')!);
  });
  await act(async () => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  });
  await act(async () => {
    fireEvent.click(screen.getByText('Close').closest('button')!);
    fireEvent.click(screen.getByText('Cancel'));
  });
};

it('holds the prices and the sheet while a save is on its way, and keeps what was typed when it is refused', async () => {
  fireEvent.change(price(), { target: { value: '0.55' } });
  await tap('apps-added-save');

  expect(screen.getByTestId('apps-added-save').textContent).toBe('Saving…');
  expect(price().matches(':disabled')).toBe(true);
  expect(screen.getByTestId('apps-added-remove').matches(':disabled')).toBe(true);
  await tap('apps-added-save');
  await tryToLeave();
  expect(onClose).not.toHaveBeenCalled();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).prices).toEqual({ song: 550_000 });

  await answer(422, { error: 'It asks for a key. Add Universe’s key.' });
  expect(price().value).toBe('0.55');
  expect(price().matches(':disabled')).toBe(false);
  expect(screen.getByTestId('apps-added-error').textContent).toBe('It asks for a key. Add Universe’s key.');
  await tryToLeave();
  expect(onClose).toHaveBeenCalled();
});

it('closes once a save is through', async () => {
  await tap('apps-added-save');
  await answer(200);
  expect(onSaved).toHaveBeenCalledTimes(1);
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('holds the sheet while a removal is on its way', async () => {
  await tap('apps-added-remove');
  await tap('apps-added-remove');

  expect(screen.getByTestId('apps-added-remove').textContent).toBe('Removing…');
  expect(price().matches(':disabled')).toBe(true);
  await tap('apps-added-remove');
  await tryToLeave();
  expect(onClose).not.toHaveBeenCalled();
  expect(fetchMock).toHaveBeenCalledTimes(1);

  await answer(204);
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('requires a typed price and distinguishes a blank field from an explicit zero', async () => {
  fireEvent.change(price(), { target: { value: '' } });
  expect(price().value).toBe('');
  expect(screen.getByTestId('apps-added-save').matches(':disabled')).toBe(true);
  await tap('apps-added-save');
  expect(fetchMock).not.toHaveBeenCalled();
  fireEvent.change(price(), { target: { value: '0' } });
  expect(screen.getByTestId('apps-added-save').matches(':disabled')).toBe(false);
});

it('keeps the price entered in Arabic digits through save', async () => {
  fireEvent.change(price(), { target: { value: '٠٫٥٥' } });
  await tap('apps-added-save');
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).prices).toEqual({ song: 550_000 });
});
