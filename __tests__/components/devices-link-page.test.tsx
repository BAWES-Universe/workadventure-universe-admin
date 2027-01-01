/** @jest-environment jsdom */

import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';

const authenticatedFetch = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => authenticatedFetch(...args) }));
jest.mock('@/app/admin/orbit-frame-context', () => ({ useOrbitFrame: () => ({ replacePage: jest.fn() }) }));

import LinkDevicePage from '@/app/admin/devices/link/page';

const answer = (data: unknown, ok = true) => ({ ok, status: ok ? 200 : 503, json: async () => data });
const claimed = { ok: true, state: 'claimed', model: 'Test Brick', startedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString(), deviceName: null, botIds: [], deviceId: null };

it('offers to read your Bricks again when that failed, and goes on once it works', async () => {
  window.sessionStorage.setItem('orbit_device_link', 'x'.repeat(43));
  authenticatedFetch
    .mockResolvedValueOnce(answer(claimed))
    .mockResolvedValueOnce(answer({}, false))
    .mockResolvedValue(answer({ devices: [], bricks: [{ id: 'Ana', name: 'Ana', description: null, look: null, enabled: true }], canLink: true }));
  render(<LinkDevicePage />);
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(screen.getByRole('alert').textContent).toContain('We couldn’t load your Bricks.');

  await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Try again' })));
  expect(screen.queryByRole('alert')).toBeNull();
  expect((screen.getByRole('button', { name: 'Link 1 Brick' }) as HTMLButtonElement).disabled).toBe(false);
});
