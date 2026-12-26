/** A world or universe keeps its address while a room under it has a map file, built in or not. */
import { NextRequest } from 'next/server';
import { PATCH as patchUniverse } from '@/app/api/admin/universes/[id]/route';
import { PATCH as patchWorld } from '@/app/api/admin/worlds/[id]/route';
import { prisma } from '@/lib/db';

jest.mock('@/lib/db', () => ({
  prisma: {
    universe: { findUnique: jest.fn(), update: jest.fn() },
    world: { findUnique: jest.fn(), update: jest.fn() },
    room: { findMany: jest.fn() },
    $queryRaw: jest.fn(),
    $transaction: jest.fn(),
  },
}));
jest.mock('@/lib/auth', () => ({ requireAuth: jest.fn() }));

const play = 'https://play.example.test';
const file = (areas: unknown[]) => ({ areas, entities: {} });
let files: Record<string, unknown>;

beforeEach(() => {
  jest.clearAllMocks();
  jest.replaceProperty(process, 'env', {
    ...process.env, PUBLIC_MAP_STORAGE_URL: 'https://storage.example.test', MAP_STORAGE_API_TOKEN: 'test',
    PLAY_URL: play, DEFAULT_DOMAIN: 'play.example.test',
  });
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  files = {};
  jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
    const found = files[new URL(String(input)).pathname.slice(1)];
    return found ? Response.json(found) : new Response(null, { status: 404, headers: { 'x-powered-by': 'Express' } });
  });
  (prisma.universe.findUnique as jest.Mock).mockImplementation(async ({ where }) => (where.id ? { id: 'u1', slug: 'u' } : null));
  (prisma.world.findUnique as jest.Mock).mockImplementation(async ({ where }) =>
    where.id ? { id: 'w1', slug: 'w', universeId: 'u1', universe: { ownerId: 'o', slug: 'u' } } : null);
  (prisma.room.findMany as jest.Mock).mockResolvedValue(
    ['empty', 'office'].map(slug => ({ slug, wamUrl: null, world: { slug: 'w' } })));
  (prisma.universe.update as jest.Mock).mockResolvedValue({});
  (prisma.world.update as jest.Mock).mockResolvedValue({});
  (prisma.$transaction as jest.Mock).mockImplementation(async (run) => run(prisma));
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

const kept = (place: string) =>
  `A room in this ${place} has already been opened, so its address can't change. You can still change its name.`;

describe.each(['universe', 'world'] as const)('the address of a %s', (place) => {
  it.each([
    ['has something built in it', file([{ name: 'Exit' }])],
    ['was opened and left empty, where someone inside can still save', file([])],
  ])('stays while one of its rooms %s, and the name can still change', async (_what, saved) => {
    files['play.example.test/u/w/office/map.wam'] = saved;
    const response = await save(place, { slug: 'new' });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: 'ADDRESS_BUILT', error: kept(place) });
    expect(prisma[place].update).not.toHaveBeenCalled();
    expect((await save(place, { name: 'New name' })).status).toBe(200);
  });

  it('changes while none of its rooms has a file, written only over the address that was checked', async () => {
    expect((await save(place, { slug: 'new' })).status).toBe(200);
    expect(prisma[place].update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: `${place[0]}1`, slug: place[0] },
    }));
  });

  it('is locked before the rooms are looked at, so a first visit cannot add a file in between', async () => {
    await save(place, { slug: 'new' });
    const [query] = (prisma.$queryRaw as jest.Mock).mock.calls[0];
    expect(query.join('?')).toContain('FOR UPDATE');
    expect((prisma.$queryRaw as jest.Mock).mock.invocationCallOrder[0])
      .toBeLessThan(jest.mocked(fetch).mock.invocationCallOrder[0]);
  });

  it('refuses an old page whose address was renamed while it was saving', async () => {
    (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
    const response = await save(place, { slug: 'new' });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe(
      `Someone else changed this ${place}. What you typed is still here. Copy it first, then reload.`);
    expect(prisma[place].update).not.toHaveBeenCalled();
  });

  it('stays when the rooms cannot be checked, and says which room', async () => {
    jest.mocked(fetch).mockRejectedValue(new Error('down'));
    const response = await save(place, { slug: 'new' });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Could not check the room at u/w/empty. Please try again.' });
    expect(prisma[place].update).not.toHaveBeenCalled();
  });

  it.each(['MAP_STORAGE_API_TOKEN', 'PUBLIC_MAP_STORAGE_URL', 'PLAY_URL'])(
    'stays when %s is missing, not taking unchecked rooms for empty ones', async (name) => {
      delete process.env[name];
      expect((await save(place, { slug: 'new' })).status).toBe(503);
      expect(prisma[place].update).not.toHaveBeenCalled();
    });

  it('changes where there is no map storage at all, unless a room already had a map', async () => {
    delete process.env.PUBLIC_MAP_STORAGE_URL;
    delete process.env.MAP_STORAGE_API_TOKEN;
    expect((await save(place, { slug: 'new' })).status).toBe(200);
    (prisma.room.findMany as jest.Mock).mockResolvedValue(
      [{ slug: 'office', wamUrl: 'https://storage.example.test/play.example.test/u/w/office/map.wam', world: { slug: 'w' } }]);
    expect((await save(place, { slug: 'new' })).status).toBe(503);
  });

  it('stops checking after 45 seconds in all, though each batch is in time', async () => {
    (prisma.room.findMany as jest.Mock).mockResolvedValue(
      Array.from({ length: 100 }, (_, i) => ({ slug: `room-${i}`, wamUrl: null, world: { slug: 'w' } })));
    let now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    jest.mocked(fetch).mockImplementation(async () => {
      now += 1_000;
      return new Response(null, { status: 404, headers: { 'x-powered-by': 'Express' } });
    });
    const response = await save(place, { slug: 'new' });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Could not check this room address. Please try again.' });
    expect(prisma[place].update).not.toHaveBeenCalled();
    expect(jest.mocked(fetch).mock.calls.length).toBeLessThan(60);
  });
});
