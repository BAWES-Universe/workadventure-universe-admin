/**
 * Your places, for the game's Space tab: only rooms you could enter, whichever list they are in, your role in each
 * universe, and a star that can be given twice without counting twice.
 */
jest.mock('@/lib/db', () => ({
  prisma: {
    universe: { findMany: jest.fn(), findFirst: jest.fn() },
    universeMember: { findMany: jest.fn(), count: jest.fn() },
    worldMember: { findMany: jest.fn() },
    room: { findMany: jest.fn(), findUnique: jest.fn() },
    roomAccess: { findMany: jest.fn() },
    favorite: { findMany: jest.fn(), findFirst: jest.fn(), groupBy: jest.fn(), create: jest.fn(), deleteMany: jest.fn(), count: jest.fn() },
    user: { findMany: jest.fn() },
    $transaction: jest.fn(),
    $executeRaw: jest.fn(),
  },
}));
const mockHidden = jest.fn();
jest.mock('@/lib/system-user', () => ({
  ...jest.requireActual('@/lib/system-user'),
  hiddenSystemOwnerId: () => mockHidden(),
}));
jest.mock('@/lib/woka-avatar', () => ({ wokaLayersForMany: jest.fn().mockResolvedValue(new Map([['p1', ['layer']]])) }));

import { prisma } from '@/lib/db';
import { myPlaces, placesOfUniverse, RECENT_ROOMS, searchPlaces, starRoom } from '@/lib/my-places';

const db = prisma as unknown as Record<string, Record<string, jest.Mock>> & { $transaction: jest.Mock; $executeRaw: jest.Mock };
const ME = { id: 'me', uuid: 'me-uuid', email: null, name: 'Me', tags: [], isSuperAdmin: false };

function room(id: string, over: { isPublic?: boolean; world?: string; worldPublic?: boolean; owner?: string } = {}) {
  return {
    id,
    name: `Room ${id}`,
    description: null,
    slug: `slug ${id}`,
    isPublic: over.isPublic ?? true,
    world: {
      id: over.world ?? 'w1',
      name: 'Town',
      slug: 'town',
      isPublic: over.worldPublic ?? true,
      universe: { id: 'u1', name: 'Harbour', slug: 'harbour', isPublic: true, ownerId: over.owner ?? 'someone' },
    },
  };
}
const universe = (id: string, ownerId: string, rooms = 1) => ({
  id,
  name: `Universe ${id}`,
  ownerId,
  isPublic: true,
  worlds: [{ id: `${id}-w`, isPublic: true, rooms: Array.from({ length: rooms }, (_, index) => ({ id: `${id}-${index}`, isPublic: true })) }],
});

beforeEach(() => {
  jest.clearAllMocks();
  mockHidden.mockResolvedValue(null);
  for (const [table, methods] of Object.entries(db)) {
    if (table.startsWith('$')) continue;
    for (const method of Object.values(methods)) method.mockResolvedValue([]);
  }
  db.favorite.count.mockResolvedValue(0);
  db.universeMember.count.mockResolvedValue(0);
  db.$transaction.mockImplementation((run: (tx: unknown) => unknown) => run(prisma));
});

describe('myPlaces', () => {
  it('lists your own universes first, then the ones you joined, each with your roles, highest first', async () => {
    db.universe.findMany.mockResolvedValue([universe('mine', 'me', 2)]);
    db.universeMember.findMany.mockResolvedValue([
      { universe: universe('joined', 'someone', 3), roles: [{ role: { name: 'Editor', position: 1 } }, { role: { name: 'Admin', position: 5 } }] },
      { universe: universe('mine', 'me', 2), roles: [] },
      { universe: universe('plain', 'someone'), roles: [] },
    ]);
    const { universes } = await myPlaces(ME);
    expect(universes).toEqual([
      { id: 'mine', name: 'Universe mine', roles: ['Owner'], owner: true, rooms: 2 },
      { id: 'joined', name: 'Universe joined', roles: ['Admin', 'Editor'], owner: false, rooms: 3 },
      { id: 'plain', name: 'Universe plain', roles: ['Member'], owner: false, rooms: 1 },
    ]);
  });

  it('leaves out starred and visited rooms that were made private, unless you are a member of their world', async () => {
    db.favorite.findMany.mockImplementation(({ select }: { select: { room?: unknown } }) =>
      Promise.resolve(select.room ? [{ room: room('a') }, { room: room('b', { isPublic: false }) }, { room: room('c', { isPublic: false, world: 'w2' }) }] : [{ roomId: 'a' }]),
    );
    db.favorite.groupBy.mockResolvedValue([{ roomId: 'a', _count: { _all: 4 } }]);
    db.worldMember.findMany.mockResolvedValue([{ worldId: 'w2' }]);
    const { starred } = await myPlaces(ME);
    expect(starred.map(({ id }) => id)).toEqual(['a', 'c']);
    expect(starred[0]).toMatchObject({ stars: 4, starred: true, playPath: '/@/harbour/town/slug%20a' });
  });

  it('shows each room you were in once, newest first, and only the last few', async () => {
    const ids = ['r3', 'r1', 'r3', 'r2', 'r1', 'r4', 'r5', 'r6', 'r7', 'r8'];
    db.roomAccess.findMany.mockResolvedValue(ids.map((roomId) => ({ roomId })));
    db.room.findMany.mockResolvedValue(['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8'].map((id) => room(id)));
    const { recent } = await myPlaces(ME);
    expect(recent.map(({ id }) => id)).toEqual(['r3', 'r1', 'r2', 'r4', 'r5', 'r6']);
    expect(recent).toHaveLength(RECENT_ROOMS);
  });

  it("asks for nothing of System's while its spaces are hidden", async () => {
    mockHidden.mockResolvedValue('system');
    await myPlaces(ME);
    expect(db.universe.findMany.mock.calls[0][0].where).toEqual({ AND: [{ ownerId: 'me' }, { ownerId: { not: 'system' } }] });
    expect(db.universeMember.findMany.mock.calls[0][0].where).toEqual({ userId: 'me', universe: { ownerId: { not: 'system' } } });
  });
});

describe('placesOfUniverse', () => {
  const found = { id: 'u1', name: 'Harbour', isPublic: true, ownerId: 'someone', worlds: [{ id: 'w1' }, { id: 'w2' }] };

  it('gives the rooms you can enter, by world', async () => {
    db.universe.findFirst.mockResolvedValue(found);
    db.room.findMany.mockResolvedValue([room('a'), room('b', { world: 'w2', worldPublic: false }), room('c')]);
    const places = await placesOfUniverse(ME, 'u1');
    expect(places?.universe).toEqual({ id: 'u1', name: 'Harbour' });
    expect(places?.worlds.map((world) => [world.id, world.rooms.map(({ id }) => id)])).toEqual([['w1', ['a', 'c']]]);
  });

  it('does not tell someone outside a private universe that it exists', async () => {
    db.universe.findFirst.mockResolvedValue({ ...found, isPublic: false });
    expect(await placesOfUniverse(ME, 'u1')).toBeNull();
    expect(db.room.findMany).not.toHaveBeenCalled();
    db.universeMember.count.mockResolvedValue(1);
    expect(await placesOfUniverse(ME, 'u1')).not.toBeNull();
  });
});

describe('searchPlaces', () => {
  it('answers an empty search without asking the database', async () => {
    expect(await searchPlaces(ME, '   ')).toEqual({ universes: [], rooms: [], people: [] });
    expect(db.room.findMany).not.toHaveBeenCalled();
  });

  it('leaves out private places, and puts a room called that before one in a world called that', async () => {
    db.universe.findMany.mockResolvedValue([universe('open', 'someone'), { ...universe('shut', 'someone'), isPublic: false }]);
    db.room.findMany.mockResolvedValue([
      { ...room('a'), name: 'Quiet corner' },
      { ...room('b'), name: 'The town hall' },
      { ...room('c'), name: 'Town square' },
      { ...room('d', { isPublic: false }), name: 'Town cellar' },
    ]);
    const found = await searchPlaces(ME, 'town');
    expect(found.universes.map(({ id }) => id)).toEqual(['open']);
    expect(found.rooms.map(({ name }) => name)).toEqual(['Town square', 'The town hall', 'Quiet corner']);
  });

  it('finds people by name only, never guests, and never sends an address', async () => {
    db.user.findMany.mockResolvedValue([{ id: 'p1', uuid: 'p1-uuid', name: 'Sara' }]);
    const { people } = await searchPlaces(ME, 'sara');
    expect(people).toEqual([{ id: 'p1', uuid: 'p1-uuid', name: 'Sara', woka: ['layer'] }]);
    const { where, select } = db.user.findMany.mock.calls[0][0];
    expect(where.AND[0]).toEqual({ isGuest: false, name: { contains: 'sara', mode: 'insensitive' } });
    expect(Object.keys(select)).toEqual(['id', 'uuid', 'name']);
  });
});

describe('starRoom', () => {
  it('gives one star, however often it is asked', async () => {
    db.room.findUnique.mockResolvedValue(room('a'));
    db.favorite.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'f1' });
    db.favorite.count.mockResolvedValue(1);
    expect(await starRoom(ME, 'a', true)).toEqual({ starred: true, stars: 1 });
    expect(await starRoom(ME, 'a', true)).toEqual({ starred: true, stars: 1 });
    expect(db.favorite.create).toHaveBeenCalledTimes(1);
    expect(db.favorite.create).toHaveBeenCalledWith({ data: { userId: 'me', roomId: 'a', worldId: 'w1', universeId: 'u1' } });
  });

  it('refuses a room you cannot enter, and still lets you take a star back from it', async () => {
    db.room.findUnique.mockResolvedValue(room('a', { isPublic: false }));
    expect(await starRoom(ME, 'a', true)).toBeNull();
    expect(db.favorite.create).not.toHaveBeenCalled();
    expect(await starRoom(ME, 'a', false)).toEqual({ starred: false, stars: 0 });
    expect(db.favorite.deleteMany).toHaveBeenCalledWith({ where: { userId: 'me', roomId: 'a' } });
  });
});
