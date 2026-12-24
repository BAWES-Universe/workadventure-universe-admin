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
