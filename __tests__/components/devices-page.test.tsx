/** @jest-environment jsdom */

import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';

const authenticatedFetch = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => authenticatedFetch(...args) }));

import DevicesPage from '@/app/admin/devices/page';

const answer = (data: unknown, ok = true) => ({ ok, json: async () => data });
const listOf = (botIds: string[]) => ({
  devices: [{ id: 'device-1', name: 'Pocket Brick', model: 'Test Brick', createdAt: '2026-12-01', lastSeenAt: null, onNow: false, botIds }],
  bricks: ['Ana', 'Bo', 'Cy'].map((name) => ({ id: name, name, description: null, look: null, enabled: true })),
  canLink: true,
});

/** A read of the list that answers when the test says. */
function held() {
  let give: (value: unknown) => void = () => undefined;
  const promise = new Promise((resolve) => (give = resolve));
  return { promise, give: (value: unknown) => act(async () => give(value)) };
}

const onDevice = (name: string) => screen.getByRole('switch', { name: `${name} on this device` }) as HTMLButtonElement;
const sent = () => authenticatedFetch.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([, init]) => JSON.parse(init.body));

beforeEach(() => authenticatedFetch.mockReset());

it('holds the switches until the list shows what was just saved, so a second change keeps the first', async () => {
  const after = held();
  authenticatedFetch
    .mockResolvedValueOnce(answer(listOf(['Ana'])))
    .mockResolvedValueOnce(answer({ ok: true }))
    .mockReturnValueOnce(after.promise)
    .mockResolvedValue(answer(listOf(['Ana', 'Bo', 'Cy'])));
  render(<DevicesPage />);
  await act(async () => undefined);

  await act(async () => void fireEvent.click(onDevice('Bo')));
  expect(onDevice('Cy').disabled).toBe(true);
  await after.give(answer(listOf(['Ana', 'Bo'])));
  expect(onDevice('Cy').disabled).toBe(false);

  await act(async () => void fireEvent.click(onDevice('Cy')));
  expect(sent()).toEqual([{ botIds: ['Ana', 'Bo'] }, { botIds: ['Ana', 'Bo', 'Cy'] }]);
});

it('says when the list could not be read again, and keeps the switches held until it can', async () => {
  authenticatedFetch
    .mockResolvedValueOnce(answer(listOf(['Ana'])))
    .mockResolvedValueOnce(answer({ ok: true }))
    .mockResolvedValueOnce(answer({}, false))
    .mockResolvedValue(answer(listOf(['Ana', 'Bo'])));
  render(<DevicesPage />);
  await act(async () => undefined);

  await act(async () => void fireEvent.click(onDevice('Bo')));
  expect(screen.getByRole('alert').textContent).toContain('We couldn’t load your devices.');
  expect(onDevice('Cy').disabled).toBe(true);

  await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Try again' })));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(onDevice('Bo').getAttribute('aria-checked')).toBe('true');
  expect(onDevice('Cy').disabled).toBe(false);
});

it('reads the list again when the answer to a save is lost, so the next change keeps what was saved', async () => {
  const after = held();
  authenticatedFetch
    .mockResolvedValueOnce(answer(listOf(['Ana'])))
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockReturnValueOnce(after.promise)
    .mockResolvedValue(answer(listOf(['Ana', 'Bo', 'Cy'])));
  render(<DevicesPage />);
  await act(async () => undefined);

  await act(async () => void fireEvent.click(onDevice('Bo')));
  expect(onDevice('Cy').disabled).toBe(true);
  await after.give(answer(listOf(['Ana', 'Bo'])));

  await act(async () => void fireEvent.click(onDevice('Cy')));
  expect(sent()).toEqual([{ botIds: ['Ana', 'Bo'] }, { botIds: ['Ana', 'Bo', 'Cy'] }]);
});

it('keeps the switches held when a save and the read after it both fail', async () => {
  authenticatedFetch.mockResolvedValueOnce(answer(listOf(['Ana']))).mockRejectedValue(new TypeError('Failed to fetch'));
  render(<DevicesPage />);
  await act(async () => undefined);

  await act(async () => void fireEvent.click(onDevice('Bo')));
  expect(onDevice('Cy').disabled).toBe(true);
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
});

it.each([
  [true, 'Scan the square on a device to link it.'],
  [false, 'Linking a device isn’t available on this account yet.'],
])('says to scan only to someone who may link a device (%s)', async (canLink, text) => {
  authenticatedFetch.mockResolvedValue(answer({ devices: [], bricks: [], canLink }));
  render(<DevicesPage />);
  await act(async () => undefined);
  expect(screen.getByText(text)).toBeTruthy();
});

it('reads the list again while a disconnected device has yet to erase its apps', async () => {
  jest.useFakeTimers();
  const empty = { devices: [], bricks: [], canLink: true };
  authenticatedFetch.mockResolvedValueOnce(answer({ ...empty, erasing: [{ id: 'old', name: 'Old Brick' }] })).mockResolvedValue(answer({ ...empty, erasing: [] }));
  render(<DevicesPage />);
  await act(async () => undefined);
  expect(screen.getByText(/Old Brick: Disconnected/)).toBeTruthy();

  await act(async () => void jest.advanceTimersByTime(30_000));
  expect(screen.queryByText(/Old Brick: Disconnected/)).toBeNull();
  await act(async () => void jest.advanceTimersByTime(90_000));
  expect(authenticatedFetch).toHaveBeenCalledTimes(2);
  jest.useRealTimers();
});
