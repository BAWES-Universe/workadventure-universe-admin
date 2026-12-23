/**
 * Who someone may write to or invite over without asking first: friends and people in a universe with them.
 */
jest.mock('@/lib/db', () => ({
  prisma: {
    friendship: { findMany: jest.fn() },
    universeMember: { findMany: jest.fn() },
    universe: { findMany: jest.fn() },
    chatRequest: { findMany: jest.fn() },
    user: { findMany: jest.fn() },
  },
}));

import { reachableBy, whoMayWrite } from '@/lib/contact';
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

it('reaches who said yes to a message, whichever of the two sent it, until a block', async () => {
  db.chatRequest.findMany.mockResolvedValue([{ fromId: 'me', toId: 'omar' }, { fromId: 'lina', toId: 'me' }, { fromId: 'me', toId: 'nasser' }]);
  db.friendship.findMany.mockResolvedValue([{ user1Id: 'me', user2Id: 'nasser', status: 'blocked' }]);
  expect(await reach('omar', 'lina', 'nasser', 'maha')).toEqual(['lina', 'omar']);
  expect(db.chatRequest.findMany.mock.calls[0][0].where.status).toBe('accepted');
});

it('says by chat address who may write and whom you blocked, and nothing of who blocked you', async () => {
  db.user.findMany.mockResolvedValue([
    { id: 'omar', matrixChatId: '@omar' },
    { id: 'nasser', matrixChatId: '@nasser' },
    { id: 'maha', matrixChatId: '@maha' },
  ]);
  const blocks = [{ user1Id: 'me', user2Id: 'nasser', status: 'blocked', requestedById: 'me' }, { user1Id: 'maha', user2Id: 'me', status: 'blocked', requestedById: 'maha' }];
  db.friendship.findMany.mockImplementation(({ where }: { where: { requestedById?: string; status: unknown } }) =>
    Promise.resolve(where.requestedById ? blocks.filter((row) => row.requestedById === where.requestedById) : [...blocks, { user1Id: 'me', user2Id: 'omar', status: 'accepted' }]),
  );
  expect(await whoMayWrite('me', ['@omar', '@nasser', '@maha', '@nobody'])).toEqual({ reachable: ['@omar'], blocked: ['@nasser'] });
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
