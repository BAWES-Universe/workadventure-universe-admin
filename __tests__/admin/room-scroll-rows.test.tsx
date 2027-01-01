/** @jest-environment jsdom */

import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import MembersRow from '@/app/admin/components/members-row';
import { AlsoIn } from '@/app/admin/components/place-hero';
import { MembersCards } from '@/app/admin/invitations/members-cards';
import { LiveNowView } from '@/app/admin/components/live/live-now';
import RecentVisitors from '@/app/admin/components/recent-visitors';
import { ToastProvider } from '@/components/ui/toast';

const members = Array.from({ length: 8 }, (_, i) => ({
  id: String(i), name: `Person ${i}`, tags: ['legacy', 'admin'], isUniverseOwner: false,
  user: { id: String(i), name: `Person ${i}`, email: null },
}));
const rooms = members.slice(0, 4).map(({ id }) => ({
  id, name: `Room ${id}`, favorites: 0, playPath: '/@/u/w/' + id, accesses: null, peak: null, description: null,
  here: { count: 0, bots: 0, people: [], youAreHere: false },
}));

jest.mock('@/lib/client-auth', () => ({
  authenticatedFetch: async () => ({
    ok: true,
    json: async () => ({ visitors: Array.from({ length: 8 }, (_, i) => ({
      key: String(i), userId: String(i), guest: false, name: `Visitor ${i}`, woka: [], at: new Date().toISOString(),
      room: { id: 'r', name: 'Room' },
    })) }),
  }),
}));

// Give jsdom the scrollable width of an embedded desktop panel. On touch, the same items remain native scroll targets.
function exercise(label: string, rtl = false) {
  const row = document.querySelector<HTMLElement>('[data-back]')!;
  if (rtl) row.style.direction = 'rtl';
  Object.defineProperty(row, 'clientWidth', { configurable: true, value: 443 });
  Object.defineProperty(row, 'scrollWidth', { configurable: true, value: 640 });
  const move = jest.fn();
  row.scrollTo = move;
  fireEvent.scroll(row);
  const back = screen.getByRole('button', { name: `Back: ${label}` }) as HTMLButtonElement;
  const next = screen.getByRole('button', { name: `More: ${label}` }) as HTMLButtonElement;
  expect(back.disabled).toBe(true);
  fireEvent.click(next);
  expect(move).toHaveBeenLastCalledWith(expect.objectContaining({ left: rtl ? -197 : 197 }));
  row.scrollLeft = rtl ? -197 : 197;
  fireEvent.scroll(row);
  expect(next.disabled).toBe(true);
  expect(back.disabled).toBe(false);
  fireEvent.click(back);
  expect(Math.abs(move.mock.calls[1][0].left)).toBe(0);
  row.scrollLeft = 0;
  Object.defineProperty(row, 'clientWidth', { configurable: true, value: 640 });
  fireEvent.scroll(row);
  expect(screen.queryByRole('button', { name: `More: ${label}` })).toBeNull();
}

it('reaches world and room members and keeps the Admin pill above a legacy tag', () => {
  render(<MembersRow worldId="world" preview={{
    members, total: 8, canManage: false, yourTags: [], yourId: null, universeName: null, universeId: null,
  }} />);
  expect(screen.getAllByText('Admin')).toHaveLength(8);
  exercise('members');
});

it.each(['room', 'world', 'universe'] as const)('measures recent visitors when they arrive for a %s', async scope => {
  render(<ToastProvider><RecentVisitors scope={scope} id="one" /></ToastProvider>);
  await screen.findByText('Visitor 7');
  exercise('recent visitors');
});

it('keeps every invitation face reachable in either direction', () => {
  render(<MembersCards members={members} total={12} worldHref="/admin/worlds/w" />);
  exercise('invitation members', true);
  expect(screen.getByText('See all').closest('a')?.getAttribute('href')).toBe('/admin/worlds/w');
});

it('moves the other rooms of this world', () => {
  render(<AlsoIn rooms={rooms} worldName="Garden" />);
  exercise('Also in Garden');
});

it('moves Live now on Space without removing its filters', () => {
  const places = rooms.map(room => ({
    roomId: room.id, name: room.name, universe: { id: 'u', name: 'Demo' }, world: { id: 'w', name: 'Garden' },
    playPath: room.playPath, count: 1, guests: 1, bots: 0, people: [], here: false,
  }));
  render(<LiveNowView layout="space" view={{ available: true, generatedAt: 1, places, people: [], botRooms: [] }} />);
  exercise('live now');
  fireEvent.click(screen.getByRole('button', { name: 'Friends' }));
  expect(screen.queryAllByTestId('live-place')).toHaveLength(0);
});

it('uses the reading direction for the invitation arrows and the selected card', () => {
  const original = document.documentElement.lang;
  document.documentElement.lang = 'ar-SA';
  try {
    render(<MembersCards members={members} total={12} worldHref="/admin/worlds/w" />);
    const row = screen.getByRole('list');
    Object.defineProperty(row, 'clientWidth', { configurable: true, value: 443 });
    Object.defineProperty(row, 'scrollWidth', { configurable: true, value: 640 });
    fireEvent.scroll(row);
    expect(screen.getByRole('button', { name: 'المزيد: أعضاء الدعوة' })).toBeTruthy();
    const first = screen.getByRole('button', { name: 'Person 0, مشرف' });
    fireEvent.click(first);
    fireEvent.keyDown(first, { key: 'ArrowLeft' });
    expect(screen.getByRole('button', { name: 'Person 1, مشرف' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    expect(first.getAttribute('aria-pressed')).toBe('true');
  } finally {
    document.documentElement.lang = original;
  }
});
