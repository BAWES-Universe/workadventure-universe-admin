/** The places open to everyone: in the order Orbit's own lists have, without one that was made private meanwhile. */
jest.mock('@/lib/db', () => ({
  prisma: {
    world: { findMany: jest.fn() },
    universe: { findMany: jest.fn() },
    favorite: { findMany: jest.fn() },
    $queryRaw: jest.fn(),
  },
}));
jest.mock('@/lib/system-user', () => ({ ...jest.requireActual('@/lib/system-user'), hiddenSystemOwnerId: async () => 'system' }));
const mockLive = jest.fn();
const mockSnapshot = jest.fn();
jest.mock('@/lib/live-presence', () => ({
  fetchPresenceSnapshot: () => mockSnapshot(),
  buildLiveView: (...args: unknown[]) => mockLive(...args),
}));
const mockRooms = jest.fn();
jest.mock('@/lib/my-places', () => ({
  membersOf: () => 4,
  numbersOf: async () => new Map([['w1', { totalAccesses: 12 }]]),
  placeNumbers: (summary?: { totalAccesses: number }) => ({ visits: summary?.totalAccesses ?? 0, peakHourUtc: null }),
  roomsByIds: (...args: unknown[]) => mockRooms(...args),
  starsOfWorlds: async () => new Map([['w1', 3]]),
  universeFacts: async () => ({ stars: new Map([['u1', 5]]), starred: new Set(['u1']), ownerListed: new Set() }),
}));

import { prisma } from '@/lib/db';
import { OPEN_PAGE_SIZE, openPlaces, openPlacesAtAGlance, POPULAR_ROOMS, resetOpenPlacesCache } from '@/lib/open-places';

const db = prisma as unknown as { world: { findMany: jest.Mock }; universe: { findMany: jest.Mock }; favorite: { findMany: jest.Mock }; $queryRaw: jest.Mock };
const ME = { id: 'me', uuid: 'me-uuid', email: null, name: 'Me', tags: [], isSuperAdmin: false };
const list = (...ids: string[]) => ids.map((id) => ({ id, total: BigInt(ids.length) }));

beforeEach(() => {
  jest.clearAllMocks();
  resetOpenPlacesCache();
  db.$queryRaw.mockResolvedValue([]);
  db.favorite.findMany.mockResolvedValue([]);
  mockRooms.mockImplementation((ids: string[]) => Promise.resolve(ids.map((id) => ({ id, open: id !== 'shut' }))));
});

it('pages through the rooms, and leaves out one that was made private in the last minute', async () => {
  const ids = [...Array.from({ length: OPEN_PAGE_SIZE - 1 }, (_, index) => `r${index}`), 'shut', 'last'];
  db.$queryRaw.mockResolvedValue(list(...ids));
  const first = await openPlaces(ME, 'rooms', 'popular', 1);
  expect(first.total).toBe(ids.length);
  expect(first.places).toHaveLength(OPEN_PAGE_SIZE - 1);
  expect((await openPlaces(ME, 'rooms', 'popular', 2)).places).toEqual([{ id: 'last', open: true }]);
  // The order is the same for everyone, and is not counted again for the second page.
  expect(db.$queryRaw).toHaveBeenCalledTimes(1);
});

it('asks again after an order that could not be made', async () => {
  db.$queryRaw.mockRejectedValueOnce(new Error('down')).mockResolvedValue(list('r1'));
  await expect(openPlaces(ME, 'rooms', 'new', 1)).rejects.toThrow('down');
  expect((await openPlaces(ME, 'rooms', 'new', 1)).places).toHaveLength(1);
});

it('puts the fullest first among the ones with people in them, and never one that is not open', async () => {
  db.$queryRaw.mockResolvedValue(list('r1', 'r2', 'r3'));
  mockSnapshot.mockResolvedValue({});
  const place = (roomId: string, count: number) => ({ roomId, count, world: { id: 'w1' }, universe: { id: 'u1' } });
  mockLive.mockResolvedValue({ places: [place('r3', 2), place('private', 9), place('r1', 5)] });
  const { places, total } = await openPlaces(ME, 'rooms', 'live', 1);
  expect(places.map(({ id }) => id)).toEqual(['r1', 'r3']);
  expect(total).toBe(2);
  mockSnapshot.mockResolvedValue(null);
  expect(await openPlaces(ME, 'rooms', 'live', 1)).toEqual({ kind: 'rooms', total: 0, places: [] });
});

it('says of a world and of a universe what their cards show', async () => {
  db.$queryRaw.mockResolvedValueOnce(list('w1')).mockResolvedValueOnce([{ id: 'w1', universe: 'harbour', world: 'town', room: 'souk 1' }]);
  db.world.findMany.mockResolvedValue([
    { id: 'w1', name: 'Town', description: 'The market square', featured: false, universe: { id: 'u1', name: 'Harbour' }, _count: { rooms: 2 } },
  ]);
  db.favorite.findMany.mockResolvedValue([{ worldId: 'w1' }]);
  expect((await openPlaces(ME, 'worlds', 'popular', 1)).places).toEqual([
    {
      id: 'w1',
      name: 'Town',
      description: 'The market square',
      featured: false,
      universe: { id: 'u1', name: 'Harbour' },
      rooms: 2,
      stars: 3,
      starred: true,
      picture: '/@/harbour/town/souk%201',
      visits: 12,
      peakHourUtc: null,
    },
  ]);
  db.$queryRaw.mockResolvedValueOnce(list('u1', 'gone')).mockResolvedValueOnce([]);
  db.universe.findMany.mockResolvedValue([{ id: 'u1', name: 'Harbour', description: null, featured: true, ownerId: 'x', _count: { members: 3, worlds: 2 } }]);
  expect((await openPlaces(ME, 'universes', 'popular', 1)).places).toEqual([
    { id: 'u1', name: 'Harbour', description: null, featured: true, worlds: 2, members: 4, stars: 5, starred: true, picture: null, visits: 0, peakHourUtc: null },
  ]);
});

it('gives Space a few of the most visited rooms, and how many places there are', async () => {
  const ids = ['shut', ...Array.from({ length: 20 }, (_, index) => `r${index}`)];
  db.$queryRaw.mockResolvedValue(list(...ids));
  const glance = await openPlacesAtAGlance(ME);
  expect(glance.popular.map(({ id }) => id)).toEqual(ids.slice(1, POPULAR_ROOMS + 1));
  expect(glance.open).toEqual({ rooms: 21, worlds: 21, universes: 21 });
});
