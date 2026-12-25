/** @jest-environment node */

import { NextRequest } from 'next/server';
import { GET } from '@/app/api/admin/rooms/[id]/members/[userId]/route';

const db = {
  room: { findUnique: jest.fn() },
  user: { findUnique: jest.fn() },
  worldMember: { findMany: jest.fn() },
  universeMember: { findUnique: jest.fn() },
  membershipInvitation: { findFirst: jest.fn() },
  role: { findMany: jest.fn() },
};
jest.mock('@/lib/db', () => ({
  get prisma() {
    return db;
  },
}));
jest.mock('@/lib/access-scope', () => ({
  getViewer: jest.fn(async () => ({ kind: 'user', user: { id: 'admin' } })),
  accessDetailFor: jest.fn(async () => 'full'),
  forbiddenResponse: jest.fn(),
  unauthorizedResponse: jest.fn(),
}));
const mockWorlds = jest.fn();
jest.mock('@/lib/role-access', () => ({ accessFor: jest.fn(async () => ({})), worldsAllowing: () => mockWorlds() }));
const mockSeesHidden = jest.fn();
jest.mock('@/lib/universe-route', () => ({ seesHiddenRoles: () => mockSeesHidden() }));

async function card(scope?: 'universe') {
  const request = new NextRequest(`http://orbit.test/api/admin/rooms/r1/members/omar${scope ? `?scope=${scope}` : ''}`);
  return (await GET(request, { params: Promise.resolve({ id: 'r1', userId: 'omar' }) })).json();
}

beforeEach(() => {
  db.room.findUnique.mockResolvedValue({ world: { id: 'w1', name: 'HQ', universeId: 'u1', universe: { ownerId: 'owner', name: 'BAWES' } } });
  db.user.findUnique.mockResolvedValue({ isGuest: false });
  db.universeMember.findUnique.mockResolvedValue({ id: 'um1' });
  db.membershipInvitation.findFirst.mockResolvedValue(null);
  // In another world of the universe, not in the room's.
  db.worldMember.findMany.mockImplementation(async ({ where }: { where: { worldId?: string } }) => (where.worldId ? [] : [{ tags: ['member'] }, { tags: ['member', 'editor'] }]));
  mockWorlds.mockReturnValue(['w2']);
  db.role.findMany.mockResolvedValue([]);
  mockSeesHidden.mockReturnValue(false);
});

it('leaves a hidden-badge role out for someone who does not change or give roles', async () => {
  db.role.findMany.mockResolvedValue([{ key: 'editor' }]);
  expect((await card('universe')).tags).toEqual(['member']);
  mockSeesHidden.mockReturnValue(true);
  expect((await card('universe')).tags).toEqual(['member', 'editor']);
});

it('judges a room or world card on that world only', async () => {
  expect(await card()).toMatchObject({ status: 'none', inUniverse: true, tags: [], canInvite: false });
});

it('counts membership of any world on a universe card, with every role once', async () => {
  expect(await card('universe')).toMatchObject({ status: 'member', universeName: 'BAWES', tags: ['member', 'editor'], canInvite: false });
});

it('offers the invitation on a universe card to someone who invites in any of its worlds', async () => {
  db.universeMember.findUnique.mockResolvedValue(null);
  db.worldMember.findMany.mockResolvedValue([]);
  expect(await card('universe')).toMatchObject({ status: 'none', canInvite: true });
  // The room's own world is not one they invite in.
  expect(await card()).toMatchObject({ status: 'none', canInvite: false });
});

it('does not offer it where they invite in no world', async () => {
  db.universeMember.findUnique.mockResolvedValue(null);
  db.worldMember.findMany.mockResolvedValue([]);
  mockWorlds.mockReturnValue([]);
  expect(await card('universe')).toMatchObject({ canInvite: false });
});
