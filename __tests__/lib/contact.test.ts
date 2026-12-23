/**
 * Who someone may write to or invite over without asking first: friends and people in a universe with them.
 */
jest.mock('@/lib/db', () => ({
  prisma: { friendship: { findMany: jest.fn() }, universeMember: { findMany: jest.fn() }, universe: { findMany: jest.fn() } },
}));

import { reachableBy } from '@/lib/contact';
import { prisma } from '@/lib/db';

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;
const reach = async (...others: string[]) => [...(await reachableBy('me', others))].sort();

beforeEach(() => {
  jest.clearAllMocks();
  for (const table of Object.values(db)) table.findMany.mockResolvedValue([]);
});

it('reaches friends, whichever of the two asked', async () => {
  db.friendship.findMany.mockResolvedValue([
    { user1Id: 'me', user2Id: 'sara', status: 'accepted' },
    { user1Id: 'omar', user2Id: 'me', status: 'accepted' },
  ]);
  expect(await reach('sara', 'omar', 'stranger')).toEqual(['omar', 'sara']);
});

it('reaches people of the same universe, its owner too, and nobody of another one', async () => {
  db.universeMember.findMany.mockResolvedValue([
    { userId: 'me', universeId: 'club' },
    { userId: 'dana', universeId: 'club' },
    { userId: 'far', universeId: 'elsewhere' },
  ]);
  db.universe.findMany.mockResolvedValue([
    { id: 'club', ownerId: 'owner' },
    { id: 'elsewhere', ownerId: 'other-owner' },
  ]);
  expect(await reach('dana', 'far', 'owner', 'other-owner')).toEqual(['dana', 'owner']);
});

it('reaches the members of a universe you own without being on its list', async () => {
  db.universe.findMany.mockResolvedValue([{ id: 'mine', ownerId: 'me' }]);
  db.universeMember.findMany.mockResolvedValue([{ userId: 'dana', universeId: 'mine' }]);
  expect(await reach('dana')).toEqual(['dana']);
});

it('a block ends it, in the same universe too', async () => {
  db.universeMember.findMany.mockResolvedValue([
    { userId: 'me', universeId: 'club' },
    { userId: 'dana', universeId: 'club' },
  ]);
  db.friendship.findMany.mockResolvedValue([{ user1Id: 'dana', user2Id: 'me', status: 'blocked' }]);
  expect(await reach('dana')).toEqual([]);
});

it('asks nothing for a guest, or about yourself', async () => {
  expect([...(await reachableBy('', ['dana']))]).toEqual([]);
  expect(await reach('me')).toEqual([]);
  expect(db.friendship.findMany).not.toHaveBeenCalled();
});
