/** @jest-environment jsdom */

// Edit world sends only what was edited, so a page left open cannot put someone else's change back.

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { WorldDetailPage } from '@/app/admin/worlds/[id]/detail';

const fetchMock = jest.fn();
const canInvite = false;

jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));
jest.mock('next/navigation', () => ({
  useParams: () => ({ id: 'w1' }),
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
}));
jest.mock('@/app/admin/admin-bootstrap-context', () => ({ useIsSuperAdmin: () => false }));
jest.mock('@/app/admin/orbit-frame-context', () => ({ useReplacePage: () => jest.fn() }));
jest.mock('@/app/admin/hooks/use-place-data', () => ({
  useHere: () => ({ here: { count: 0, bots: 0, people: [], youAreHere: false }, known: false, byRoom: new Map() }),
  useMembersPreview: () => ({ universeId: 'u1', yourTags: ['editor'], members: [], total: 0 }),
  useStarToggle: () => ({ toggle: jest.fn(), busy: false }),
}));
jest.mock('@/app/admin/hooks/use-entity-summaries', () => ({ useEntitySummaries: () => ({ summary: () => undefined, failed: false, retry: jest.fn() }) }));
jest.mock('@/app/admin/components/world-safety', () => ({ __esModule: true, default: () => null, useWorldSafety: () => ({ data: null }), waitingCount: () => 0 }));
jest.mock('@/app/admin/components/member-list', () => ({ __esModule: true, default: () => null }));
jest.mock('@/app/admin/components/members-row', () => ({ __esModule: true, default: () => null }));
jest.mock('@/app/admin/components/recent-visitors', () => ({ __esModule: true, default: () => null }));
jest.mock('@/app/admin/components/universe-people', () => ({ ...jest.requireActual('@/app/admin/components/universe-people'), useCanInvite: () => canInvite }));
// The sheet has its own tests; here it only has to be there or not
jest.mock('@/app/admin/components/invite-sheet', () => ({ __esModule: true, default: () => <div data-testid="invite-sheet" /> }));

const WORLD = {
  id: 'w1', slug: 'hq', name: 'HQ', description: null, isPublic: true, featured: false, thumbnailUrl: null,
  universe: { id: 'u1', name: 'BAWES', slug: 'bawes', ownerId: 'owner' },
  rooms: [], manages: true, canEdit: true,
};
let patches: unknown[] = [];

beforeEach(() => {
  patches = [];
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
    if (init?.method === 'PATCH') patches.push(JSON.parse(init.body ?? '{}'));
    return {
      ok: true,
      status: 200,
      json: async () => (path === '/api/admin/worlds/w1' ? WORLD : path === '/api/auth/me' ? { user: { id: 'owner' } } : {}),
    };
  });
});

async function openEdit() {
  render(<WorldDetailPage />);
  fireEvent.click(await screen.findByRole('button', { name: /Edit/ }));
}

it('sends only the new name, with the settings the page loaded', async () => {
  await openEdit();
  fireEvent.change(screen.getByDisplayValue('HQ'), { target: { value: 'Head office' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(patches).toEqual([{ name: 'Head office', loaded: { slug: 'hq', isPublic: true } }]));
});

it('sends nothing when nothing was changed', async () => {
  await openEdit();
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull());
  expect(patches).toEqual([]);
});

it('shows what is saved when there is nothing to send, in case an earlier save landed without its answer', async () => {
  await openEdit();
  const reads = () => fetchMock.mock.calls.filter(([path, init]) => path === '/api/admin/worlds/w1' && !init?.method).length;
  const before = reads();
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(reads()).toBe(before + 1));
});

it('keeps the page as old as the form when the refresh after a save fails', async () => {
  await openEdit();
  const answer = fetchMock.getMockImplementation()!;
  let saved = false;
  fetchMock.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
    if (init?.method === 'PATCH') {
      saved = true;
      patches.push(JSON.parse(init.body ?? '{}'));
      // Someone else made the world private since the page loaded.
      return { ok: true, status: 200, json: async () => ({ ...WORLD, name: 'Head office', isPublic: false }) };
    }
    if (saved && path === '/api/admin/worlds/w1') return { ok: false, status: 500, json: async () => ({}) };
    return answer(path, init);
  });
  fireEvent.change(screen.getByDisplayValue('HQ'), { target: { value: 'Head office' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByText('Failed to fetch world');
  fireEvent.click(screen.getByRole('button', { name: /Edit/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(patches).toHaveLength(2));
  expect(patches[1]).toEqual({ name: 'Head office', loaded: { slug: 'hq', isPublic: true } });
});

it('says under the address why it did not change, and keeps the form', async () => {
  await openEdit();
  const answer = fetchMock.getMockImplementation()!;
  const why = "Rooms in this world already have areas or objects, so its address can't change. You can still change its name.";
  fetchMock.mockImplementation(async (path: string, init?: { method?: string; body?: string }) =>
    init?.method === 'PATCH' ? { ok: false, status: 409, json: async () => ({ error: why, code: 'ADDRESS_BUILT' }) } : answer(path, init));
  fireEvent.change(screen.getByDisplayValue('hq'), { target: { value: 'head-office' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByText(why);
  expect(screen.getAllByRole('alert')).toHaveLength(1);
  screen.getByDisplayValue('head-office');
  fireEvent.change(screen.getByDisplayValue('head-office'), { target: { value: 'hq' } });
  expect(screen.queryByText(why)).toBeNull();
});

it('keeps what was typed and offers a reload when someone else changed the world', async () => {
  await openEdit();
  const answer = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (path: string, init?: { method?: string; body?: string }) =>
    init?.method === 'PATCH'
      ? { ok: false, status: 409, json: async () => ({ error: 'Someone else changed this world. What you typed is still here. Copy it first, then reload.' }) }
      : answer(path, init));
  fireEvent.change(screen.getByDisplayValue('HQ'), { target: { value: 'Head office' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByText('Someone else changed this world');
  screen.getByText('What you typed is still here. Copy it first, then reload.');
  screen.getByRole('button', { name: 'Reload' });
  screen.getByDisplayValue('Head office');
});
