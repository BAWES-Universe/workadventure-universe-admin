/**
 * Who someone may write to or invite over without asking first: friends and people in a universe with them.
 */
jest.mock('@/lib/db', () => ({
  prisma: {
    friendship: { findMany: jest.fn() },
    universeMember: { findMany: jest.fn(), groupBy: jest.fn() },
    appSetting: { findUnique: jest.fn() },
    universe: { findMany: jest.fn() },
    chatRequest: { findMany: jest.fn() },
    user: { findMany: jest.fn() },
  },
}));

import { reachableBy, standingWith, whoMayWrite } from '@/lib/contact';
import { prisma } from '@/lib/db';

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;
const reach = async (...others: string[]) => [...(await reachableBy('me', others))].sort();

beforeEach(() => {
  jest.clearAllMocks();
  for (const table of Object.values(db)) table.findMany?.mockResolvedValue([]);
  db.appSetting.findUnique.mockResolvedValue(null);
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

describe('a universe bigger than the size a super admin set', () => {
  beforeEach(() => {
    db.appSetting.findUnique.mockResolvedValue({ value: { bigUniverse: 100 } });
    db.universeMember.findMany.mockResolvedValue([
      { userId: 'me', universeId: 'big' },
      { userId: 'dana', universeId: 'big' },
      { userId: 'omar', universeId: 'big' },
      { userId: 'me', universeId: 'small' },
      { userId: 'omar', universeId: 'small' },
      { userId: 'sara', universeId: 'big' },
      { userId: 'lina', universeId: 'big' },
    ]);
    db.universeMember.groupBy.mockResolvedValue([
      { universeId: 'big', _count: { _all: 101 } },
      { universeId: 'small', _count: { _all: 100 } },
    ]);
    db.friendship.findMany.mockResolvedValue([{ user1Id: 'me', user2Id: 'sara', status: 'accepted' }]);
    db.chatRequest.findMany.mockResolvedValue([{ fromId: 'me', toId: 'lina' }]);
  });
  const standsWith = async (id: string) => {
    const standing = await standingWith('me', ['dana', 'omar', 'sara', 'lina']);
    return { known: standing.known.has(id), reachable: standing.reachable.has(id), invitable: standing.invitable.has(id) };
  };

  it('its members know each other by name, and ask first', async () => {
    expect(await standsWith('dana')).toEqual({ known: true, reachable: false, invitable: false });
  });

  it('friends and people of a smaller universe too write directly', async () => {
    expect(await standsWith('sara')).toEqual({ known: true, reachable: true, invitable: true });
    expect(await standsWith('omar')).toEqual({ known: true, reachable: true, invitable: true });
  });

  it('a yes to a message is a yes to writing, not to being asked over', async () => {
    expect(await standsWith('lina')).toEqual({ known: true, reachable: true, invitable: false });
  });

  it('no size is set until a super admin sets one, and no universe is counted then', async () => {
    db.appSetting.findUnique.mockResolvedValue(null);
    expect(await standsWith('dana')).toEqual({ known: true, reachable: true, invitable: true });
    expect(db.universeMember.groupBy).not.toHaveBeenCalled();
  });
});
