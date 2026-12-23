/**
 * Your places, for the game's Space tab: only rooms you could enter, whichever list they are in, your role in each
 * universe, and a star that can be given twice without counting twice.
 */
jest.mock('@/lib/db', () => ({
  prisma: {
    universe: { findMany: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn() },
    universeMember: { findMany: jest.fn(), count: jest.fn() },
    worldMember: { findMany: jest.fn() },
    room: { findMany: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn() },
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
const mockFindAccount = jest.fn();
const mockSearchPeople = jest.fn();
jest.mock('@/lib/friends', () => ({
  SEARCH_MIN_LENGTH: 2,
  SEARCH_MAX_LENGTH: 64,
  findAccount: (...args: unknown[]) => mockFindAccount(...args),
  searchPeople: (...args: unknown[]) => mockSearchPeople(...args),
}));
const mockReachableBy = jest.fn();
jest.mock('@/lib/contact', () => ({ reachableBy: (...args: unknown[]) => mockReachableBy(...args) }));

import { prisma } from '@/lib/db';
import { myPlaces, placeAt, placesOfUniverse, RECENT_ROOMS, searchPlaces, starRoom, starUniverse } from '@/lib/my-places';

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
  _count: { members: 4 },
});

beforeEach(() => {
  jest.clearAllMocks();
  mockHidden.mockResolvedValue(null);
  mockFindAccount.mockResolvedValue(null);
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
    db.universeMember.findMany.mockImplementation(({ select }: { select: { universe?: unknown } }) =>
      Promise.resolve(
        select.universe
          ? [
              { universe: universe('joined', 'someone', 3), roles: [{ role: { name: 'Editor', position: 1 } }, { role: { name: 'Admin', position: 5 } }] },
              { universe: universe('mine', 'me', 2), roles: [] },
              { universe: universe('plain', 'someone'), roles: [] },
            ]
          : // The owner is on the list of members of this one, and counted there.
            [{ universeId: 'mine' }],
      ),
    );
    db.favorite.findMany.mockImplementation(({ where }: { where: { universeId?: unknown } }) => Promise.resolve(where.universeId ? [{ universeId: 'plain' }] : []));
    const { universes } = await myPlaces(ME);
    expect(universes).toEqual([
      { id: 'mine', name: 'Universe mine', roles: ['Owner'], owner: true, rooms: 2, members: 4, starred: false },
      { id: 'joined', name: 'Universe joined', roles: ['Admin', 'Editor'], owner: false, rooms: 3, members: 5, starred: false },
      { id: 'plain', name: 'Universe plain', roles: ['Member'], owner: false, rooms: 1, members: 5, starred: true },
    ]);
  });

  it('leaves out starred and visited rooms that were made private, unless you are a member of their world', async () => {
    db.favorite.findMany.mockImplementation(({ select }: { select: { room?: unknown } }) =>
      Promise.resolve(select?.room ? [{ room: room('a') }, { room: room('b', { isPublic: false }) }, { room: room('c', { isPublic: false, world: 'w2' }) }] : [{ roomId: 'a' }]),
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

  it('lists the rooms you may change, and says who works for Universe itself', async () => {
    db.room.findMany.mockResolvedValue([room('new', { owner: 'me' }), room('old', { isPublic: false, owner: 'me' })]);
    const { yours, staff } = await myPlaces(ME);
    expect(yours.map(({ id, open }) => [id, open])).toEqual([['new', true], ['old', false]]);
    expect(db.room.findMany.mock.calls[0][0].where.AND[0]).toEqual({
      OR: [
        { world: { universe: { ownerId: 'me' } } },
        { world: { members: { some: { userId: 'me', tags: { hasSome: ['admin', 'editor'] } } } } },
      ],
    });
    expect(staff).toBe(false);
    expect((await myPlaces({ ...ME, isSuperAdmin: true })).staff).toBe(true);
  });

  it("asks for nothing of System's while its spaces are hidden", async () => {
    mockHidden.mockResolvedValue('system');
    await myPlaces(ME);
    expect(db.universe.findMany.mock.calls[0][0].where).toEqual({ AND: [{ ownerId: 'me' }, { ownerId: { not: 'system' } }] });
    expect(db.universeMember.findMany.mock.calls[0][0].where).toEqual({ userId: 'me', universe: { ownerId: { not: 'system' } } });
  });
});

describe('placesOfUniverse', () => {
  const world = (id: string, tags?: string[]) => ({ id, name: `World ${id}`, description: null, isPublic: true, members: tags ? [{ tags }] : [] });
  const found = { id: 'u1', name: 'Harbour', isPublic: true, ownerId: 'someone', worlds: [world('w1'), world('w2')], members: [] as unknown[], _count: { members: 2 } };

  it('gives the rooms you can enter, by world', async () => {
    db.universe.findFirst.mockResolvedValue(found);
    db.room.findMany.mockResolvedValue([room('a'), room('b', { world: 'w2', worldPublic: false }), room('c')]);
    const places = await placesOfUniverse(ME, 'u1');
    expect(places?.universe).toEqual({ id: 'u1', name: 'Harbour', roles: [], owner: false, rooms: 2, members: 3, starred: false });
    expect(places?.worlds.map((world) => [world.id, world.rooms.map(({ id }) => id)])).toEqual([['w1', ['a', 'c']]]);
  });

  it('says where you may make a room, and shows an empty world to who can fill it', async () => {
    db.universe.findFirst.mockResolvedValue({
      ...found,
      worlds: [world('w1', ['member']), world('w2', ['editor']), world('w3')],
      members: [{ roles: [{ role: { name: 'Member', position: 0 } }, { role: { name: 'Editor', position: 2 } }] }],
    });
    db.room.findMany.mockResolvedValue([room('a')]);
    const places = await placesOfUniverse(ME, 'u1');
    expect(places?.universe.roles).toEqual(['Editor', 'Member']);
    expect(places?.worlds.map(({ id, canBuild, open }) => [id, canBuild, open])).toEqual([['w1', false, true], ['w2', true, true]]);
    db.universe.findFirst.mockResolvedValue({ ...found, ownerId: 'me', worlds: [world('w3')] });
    expect((await placesOfUniverse(ME, 'u1'))?.worlds.map(({ id, canBuild }) => [id, canBuild])).toEqual([['w3', true]]);
  });

  it('does not tell someone outside a private universe that it exists', async () => {
    db.universe.findFirst.mockResolvedValue({ ...found, isPublic: false });
    expect(await placesOfUniverse(ME, 'u1')).toBeNull();
    expect(db.room.findMany).not.toHaveBeenCalled();
    db.universe.findFirst.mockResolvedValue({ ...found, isPublic: false, members: [{ roles: [] }] });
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

  it('finds people as Friends does, and says who you may write to without asking', async () => {
    mockFindAccount.mockResolvedValue({ id: 'me', uuid: 'me-uuid', name: 'Me', matrixChatId: null });
    const found = (uuid: string, name: string, relationship: string) => ({ uuid, name, relationship, chatId: null, universes: [], characterTextures: [{ id: 'l', url: 'layer' }] });
    mockSearchPeople.mockResolvedValue([found('p1-uuid', 'Sara', 'friends'), found('p2-uuid', 'Sarah', 'none'), found('system-uuid', 'Sar', 'none')]);
    db.user.findMany.mockResolvedValue([{ id: 'p1', uuid: 'p1-uuid', matrixChatId: '@p1' }, { id: 'p2', uuid: 'p2-uuid', matrixChatId: '@p2' }]);
    mockReachableBy.mockResolvedValue(new Set(['p1']));
    const { people } = await searchPlaces(ME, 'sar');
    expect(people).toEqual([
      { id: 'p1', uuid: 'p1-uuid', name: 'Sara', woka: ['layer'], friend: true, reachable: true, chatId: '@p1' },
      // Where to write to someone you may not write to is not told.
      { id: 'p2', uuid: 'p2-uuid', name: 'Sarah', woka: ['layer'], friend: false, reachable: false },
    ]);
    // Someone who can't be found by name, or a block, is that search's to leave out.
    expect(mockSearchPeople).toHaveBeenCalledWith(expect.objectContaining({ id: 'me' }), 'sar');
    expect(mockReachableBy).toHaveBeenCalledWith('me', ['p1', 'p2']);
  });

  it('finds nobody for a guest, or by one letter', async () => {
    mockFindAccount.mockResolvedValue(null);
    expect((await searchPlaces(ME, 'sar')).people).toEqual([]);
    mockFindAccount.mockResolvedValue({ id: 'me', uuid: 'me-uuid', name: 'Me', matrixChatId: null });
    expect((await searchPlaces(ME, 's')).people).toEqual([]);
    expect(mockSearchPeople).not.toHaveBeenCalled();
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

describe('placeAt', () => {
  it('finds a room by its address, with its slugs decoded', async () => {
    db.room.findFirst.mockResolvedValue(room('a'));
    expect(await placeAt(ME, '/@/harbour/town/slug%20a')).toMatchObject({ id: 'a', open: true });
    expect(db.room.findFirst.mock.calls[0][0].where).toEqual({ slug: 'slug a', world: { slug: 'town', universe: { slug: 'harbour' } } });
  });

  it('says nothing of a room you cannot enter, and asks nothing for what is no address', async () => {
    db.room.findFirst.mockResolvedValue(room('a', { isPublic: false }));
    expect(await placeAt(ME, '/@/harbour/town/a')).toBeNull();
    db.room.findFirst.mockClear();
    for (const path of ['', '/@/harbour/town', 'https://elsewhere.example/@/a/b/c', '/@/%E0%A4%A/b/c']) expect(await placeAt(ME, path)).toBeNull();
    expect(db.room.findFirst).not.toHaveBeenCalled();
  });
});

describe('starUniverse', () => {
  const seen = { isPublic: true, ownerId: 'someone', worlds: [{ id: 'w1' }], members: [] as unknown[] };
  const mine = { userId: 'me', universeId: 'u1', worldId: null, roomId: null };

  it("gives one star, the same one as Orbit's, however often it is asked", async () => {
    db.universe.findUnique.mockResolvedValue(seen);
    db.favorite.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'f1' });
    expect(await starUniverse(ME, 'u1', true)).toEqual({ starred: true });
    expect(await starUniverse(ME, 'u1', true)).toEqual({ starred: true });
    expect(db.favorite.findFirst.mock.calls[0][0].where).toEqual(mine);
    expect(db.favorite.create).toHaveBeenCalledTimes(1);
  });

  it('refuses a private one you are not in, and still lets you take a star back', async () => {
    db.universe.findUnique.mockResolvedValue({ ...seen, isPublic: false });
    expect(await starUniverse(ME, 'u1', true)).toBeNull();
    expect(await starUniverse(ME, 'u1', false)).toEqual({ starred: false });
    expect(db.favorite.deleteMany).toHaveBeenCalledWith({ where: mine });
    db.universe.findUnique.mockResolvedValue({ ...seen, isPublic: false, members: [{ id: 'm1' }] });
    expect(await starUniverse(ME, 'u1', true)).toEqual({ starred: true });
  });
});
