/** A renamed world or universe brings what is saved under it to the new address. */
import { NextRequest } from 'next/server';
import { PATCH as patchUniverse } from '@/app/api/admin/universes/[id]/route';
import { PATCH as patchWorld } from '@/app/api/admin/worlds/[id]/route';
import { prisma } from '@/lib/db';

jest.mock('@/lib/db', () => ({
  prisma: {
    universe: { findUnique: jest.fn(), update: jest.fn() },
    world: { findUnique: jest.fn(), update: jest.fn() },
    room: { findMany: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    roomValueMove: { createMany: jest.fn(), findMany: jest.fn(async () => []), deleteMany: jest.fn() },
    roomFileMove: { create: jest.fn(), delete: jest.fn(), deleteMany: jest.fn(), findMany: jest.fn() },
    roomForward: { findUnique: jest.fn(), deleteMany: jest.fn(), createMany: jest.fn() },
    $queryRaw: jest.fn(),
    $transaction: jest.fn(),
  },
}));
jest.mock('@/lib/auth', () => ({ requireAuth: jest.fn() }));

const play = 'https://play.example.test';
const file = (areas: unknown[]) => ({ areas, entities: {} });
let files: Record<string, unknown>;
let moves: { id: string; from: string; to: string }[];

beforeEach(() => {
  jest.clearAllMocks();
  jest.replaceProperty(process, 'env', {
    ...process.env, PUBLIC_MAP_STORAGE_URL: 'https://storage.example.test', MAP_STORAGE_API_TOKEN: 'test',
    PLAY_URL: play, DEFAULT_DOMAIN: 'play.example.test',
  });
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  files = {};
  jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
    const key = new URL(String(input)).pathname.slice(1);
    if (key === 'move') {
      const { source, destination } = JSON.parse(String(init!.body));
      // A file, or everything in a folder.
      const moved = Object.keys(files).filter(path => path === source || path.startsWith(`${source}/`));
      if (!moved.length) return new Response('Source does not exist!', { status: 404 });
      const target = (path: string) => destination + path.slice(source.length);
      if (moved.some(path => files[target(path)])) return new Response('Destination already exist!', { status: 409 });
      for (const path of moved) {
        files[target(path)] = files[path];
        delete files[path];
      }
      return new Response(null);
    }
    const found = files[key];
    return found ? Response.json(found) : new Response(null, { status: 404, headers: { 'x-powered-by': 'Express' } });
  });
  moves = [];
  (prisma.roomFileMove.create as jest.Mock).mockImplementation(async ({ data }) => {
    const move = { id: String(moves.length + 1), ...data };
    moves.push(move);
    return move;
  });
  const forget = async ({ where }: { where: { id: string } }) => {
    const before = moves.length;
    moves = moves.filter(move => move.id !== where.id);
    return { count: before - moves.length };
  };
  (prisma.roomFileMove.delete as jest.Mock).mockImplementation(forget);
  (prisma.roomFileMove.deleteMany as jest.Mock).mockImplementation(forget);
  (prisma.roomFileMove.findMany as jest.Mock).mockImplementation(async () => [...moves]);
  (prisma.universe.findUnique as jest.Mock).mockImplementation(async ({ where }) => (where.id ? { id: 'u1', slug: 'u' } : null));
  (prisma.world.findUnique as jest.Mock).mockImplementation(async ({ where }) =>
    where.id ? { id: 'w1', slug: 'w', universeId: 'u1', universe: { ownerId: 'o', slug: 'u' } } : null);
  (prisma.room.findMany as jest.Mock).mockImplementation(async ({ where }) => (where.mapUrl ? [] :
    ['empty', 'office'].map(slug => ({ id: slug, slug, wamUrl: null, world: { slug: 'w' } }))));
  (prisma.universe.update as jest.Mock).mockResolvedValue({});
  (prisma.world.update as jest.Mock).mockResolvedValue({});
  (prisma.$transaction as jest.Mock).mockImplementation(async (run) => run(prisma));
  // The one read that asks where a renamed place is now; every other raw query is a lock that holds.
  (prisma.$queryRaw as jest.Mock).mockResolvedValue([{ id: 'locked' }]);
});
afterEach(() => jest.restoreAllMocks());

const places = { universe: patchUniverse, world: patchWorld } as const;
const save = (place: keyof typeof places, body: object) => places[place](
  new NextRequest(`${play}/api/admin/${place}s/1`, {
    method: 'PATCH', headers: { authorization: 'Bearer ' + process.env.ADMIN_API_TOKEN }, body: JSON.stringify(body),
  }),
  { params: Promise.resolve({ id: `${place[0]}1` }) },
);

describe.each(['universe', 'world'] as const)('the address of a %s', (place) => {
  const under = place === 'universe' ? 'play.example.test/u/w' : 'play.example.test/u/w';
  const renamed = place === 'universe' ? 'play.example.test/new/w' : 'play.example.test/u/new';

  it('moves everything saved under it to the new address, and the old links lead there', async () => {
    files[`${under}/office/map.wam`] = file([{ name: 'Exit' }]);
    files[`${under}/empty/map.wam`] = file([]);
    files[`${under}/assets/entities/entities.json`] = { collection: [] };
    expect((await save(place, { slug: 'new' })).status).toBe(200);
    expect(prisma[place].update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: `${place[0]}1`, slug: place[0] },
    }));
    expect(Object.keys(files).sort()).toEqual(
      ['assets/entities/entities.json', 'empty/map.wam', 'office/map.wam'].map(path => `${renamed}/${path}`));
    expect(prisma.roomForward.createMany).toHaveBeenCalledWith({ data: ['empty', 'office'].map(slug =>
      expect.objectContaining({ universeSlug: 'u', worldSlug: 'w', roomSlug: slug })) });
    expect(prisma.room.updateMany).toHaveBeenCalledWith(
      { where: { id: { in: ['empty', 'office'] } }, data: { wamUrl: null } });
    expect(moves).toEqual([]);
  });

  it('takes a new name without moving anything', async () => {
    files[`${under}/office/map.wam`] = file([{ name: 'Exit' }]);
    expect((await save(place, { name: 'New name' })).status).toBe(200);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('changes address when an old room in it has an address map storage cannot hold', async () => {
    (prisma.room.findMany as jest.Mock).mockImplementation(async ({ where }) => (where.mapUrl ? [] :
      ['old/room', 'office'].map(slug => ({ id: slug, slug, wamUrl: null, world: { slug: 'w' } }))));
    expect((await save(place, { slug: 'new' })).status).toBe(200);
  });

  it('keeps the address when an invalid room slug has a saved map that cannot be moved', async () => {
    (prisma.room.findMany as jest.Mock).mockResolvedValue([
      { id: 'old', slug: 'old/room', wamUrl: 'https://storage.example.test/previous/map.wam', world: { slug: 'w' } },
    ]);
    const response = await save(place, { slug: 'new' });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      code: 'ADDRESS_BUILT',
      error: 'This address can\u2019t be changed right now. Nothing was changed. You can still change the name.',
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(prisma[place].update).not.toHaveBeenCalled();
    expect(prisma.room.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ['maps', 'office/map.wam'],
    ['uploaded objects', 'assets/entities/entities.json'],
  ])('is not renamed onto %s a deleted one left behind, and nothing is moved', async (_what, left) => {
    files[`${renamed}/${left}`] = file([{ name: 'Theirs' }]);
    files[`${under}/office/map.wam`] = file([]);
    files[`${under}/assets/entities/entities.json`] = { collection: [] };
    const before = Object.keys(files).sort();
    const response = await save(place, { slug: 'new' });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(
      { code: 'ADDRESS_BUILT', error: 'This address already has a saved map. Choose another address.' });
    expect(Object.keys(files).sort()).toEqual(before);
    expect(moves).toEqual([]);
  });

  it('keeps the address when map storage cannot be reached', async () => {
    jest.mocked(fetch).mockRejectedValue(new Error('down'));
    const response = await save(place, { slug: 'new' });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Could not check this room address. Please try again.' });
    expect(prisma[place].update).not.toHaveBeenCalled();
  });
});
