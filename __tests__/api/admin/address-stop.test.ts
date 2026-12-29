/** A world or universe keeps its address while a room under it has something built there. */
import { NextRequest } from 'next/server';
import { PATCH as patchUniverse } from '@/app/api/admin/universes/[id]/route';
import { PATCH as patchWorld } from '@/app/api/admin/worlds/[id]/route';
import { prisma } from '@/lib/db';

jest.mock('@/lib/db', () => ({
  prisma: {
    universe: { findUnique: jest.fn(), update: jest.fn() },
    world: { findUnique: jest.fn(), update: jest.fn() },
    room: { findMany: jest.fn(), updateMany: jest.fn() },
    roomForward: { findUnique: jest.fn(), deleteMany: jest.fn(), createMany: jest.fn() },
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
  jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
    const key = new URL(String(input)).pathname.slice(1);
    if (key === 'move') {
      const { source, destination } = JSON.parse(String(init!.body));
      if (!files[source]) return new Response('Source does not exist!', { status: 404 });
      files[destination] = files[source];
      delete files[source];
      return new Response(null);
    }
    const found = files[key];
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

describe.each(['universe', 'world'] as const)('the address of a %s', (place) => {
  it('stays while one of its rooms has something built, and the name can still change', async () => {
    files['play.example.test/u/w/office/map.wam'] = file([{ name: 'Exit' }]);
    const response = await save(place, { slug: 'new' });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      code: 'ADDRESS_BUILT',
      error: `Rooms in this ${place} already have areas or objects, so its address can't change. You can still change its name.`,
    });
    expect(prisma[place].update).not.toHaveBeenCalled();
    expect(prisma.roomForward.createMany).not.toHaveBeenCalled();
    expect((await save(place, { name: 'New name' })).status).toBe(200);
  });

  it('changes while nothing is built, and sets the empty files aside', async () => {
    files['play.example.test/u/w/office/map.wam'] = file([]);
    expect((await save(place, { slug: 'new' })).status).toBe(200);
    expect(prisma[place].update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: `${place[0]}1`, slug: place[0] },
    }));
    expect(Object.keys(files)).toEqual([expect.stringMatching(/\/office\/map\.wam\.left-/)]);
    // Each room's old address now leads to it.
    expect(prisma.roomForward.createMany).toHaveBeenCalledWith({ data: ['empty', 'office'].map(slug =>
      expect.objectContaining({ universeSlug: 'u', worldSlug: 'w', roomSlug: slug })) });
    expect(prisma.room.updateMany).toHaveBeenCalledWith({
      where: { wamUrl: { in: ['https://storage.example.test/play.example.test/u/w/office/map.wam'] } },
      data: { wamUrl: null },
    });
  });

  it('stays, with every file back, when a later room is built in while the files are set aside', async () => {
    files['play.example.test/u/w/empty/map.wam'] = file([]);
    files['play.example.test/u/w/office/map.wam'] = file([]);
    const storageFake = jest.mocked(fetch).getMockImplementation()!;
    jest.mocked(fetch).mockImplementation(async (url, init) => {
      const { source } = String(url).endsWith('/move') ? JSON.parse(String(init!.body)) : { source: '' };
      if (source === 'play.example.test/u/w/office/map.wam') files[source] = file([{ name: 'Exit' }]);
      return storageFake(url, init);
    });
    const response = await save(place, { slug: 'new' });
    expect(response.status).toBe(409);
    expect(Object.keys(files).sort()).toEqual(
      ['play.example.test/u/w/empty/map.wam', 'play.example.test/u/w/office/map.wam']);
  });

  it('changes address when an old room in it has an address map storage cannot hold', async () => {
    (prisma.room.findMany as jest.Mock).mockResolvedValue(
      ['old/room', 'office'].map(slug => ({ slug, wamUrl: null, world: { slug: 'w' } })));
    expect((await save(place, { slug: 'new' })).status).toBe(200);
  });

  it('keeps the address when an invalid room slug has a saved map that cannot be checked', async () => {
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

  it('is not renamed onto maps a deleted one left behind, and nothing is moved', async () => {
    const left = place === 'universe' ? 'play.example.test/new/w/office/map.wam' : 'play.example.test/u/new/office/map.wam';
    files[left] = file([{ name: 'Theirs' }]);
    files['play.example.test/u/w/office/map.wam'] = file([]);
    const response = await save(place, { slug: 'new' });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(
      { code: 'ADDRESS_BUILT', error: 'This address already has a saved map. Choose another address.' });
    expect(Object.keys(files).sort()).toEqual([left, 'play.example.test/u/w/office/map.wam'].sort());
  });

  it('stays when what is built cannot be checked, and says which room', async () => {
    jest.mocked(fetch).mockRejectedValue(new Error('down'));
    const response = await save(place, { slug: 'new' });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Could not check the room at u/w/empty. Please try again.' });
    expect(prisma[place].update).not.toHaveBeenCalled();
  });

  it.each([
    ['a megaphone that is on', { settings: { megaphone: { enabled: true } } }],
    ['a map name', { metadata: { name: 'Town hall' } }],
    ['a map description', { metadata: { description: 'Where we meet' } }],
    ['a picture', { metadata: { thumbnail: 'https://pictures.example.test/a.png' } }],
    ['tags', { vendor: { tags: ['work'] } }],
  ])('stays while one of its rooms has %s, and says so', async (_what, set) => {
    files['play.example.test/u/w/office/map.wam'] = { ...file([]), ...set };
    const response = await save(place, { slug: 'new' });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe(
      `A room in this ${place} has its megaphone on or its own map details, so its address can't change. You can still change its name.`);
  });

  it('changes when the megaphone was switched off again and the details are empty', async () => {
    files['play.example.test/u/w/office/map.wam'] = {
      ...file([]), settings: { megaphone: { enabled: false, title: 'Talk' } },
      metadata: { name: '', description: '' }, vendor: { tags: [] }, lastCommandId: 'last',
    };
    expect((await save(place, { slug: 'new' })).status).toBe(200);
  });

  it('names areas or objects when a later room has them', async () => {
    files['play.example.test/u/w/empty/map.wam'] = { ...file([]), settings: { megaphone: { enabled: true } } };
    files['play.example.test/u/w/office/map.wam'] = file([{ name: 'Exit' }]);
    expect((await (await save(place, { slug: 'new' })).json()).error).toContain('already have areas or objects');
  });

  it('stops checking after 45 seconds in all, though each batch is in time', async () => {
    (prisma.room.findMany as jest.Mock).mockResolvedValue(
      Array.from({ length: 100 }, (_, i) => ({ slug: `room-${i}`, wamUrl: null, world: { slug: 'w' } })));
    let now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    // Each room's two looks are made together, so they take the time of one.
    jest.mocked(fetch).mockImplementation(async (input) => {
      if (!String(input).includes('.left-')) now += 1_000;
      return new Response(null, { status: 404, headers: { 'x-powered-by': 'Express' } });
    });
    const response = await save(place, { slug: 'new' });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Could not check this room address. Please try again.' });
    expect(prisma[place].update).not.toHaveBeenCalled();
    expect(jest.mocked(fetch).mock.calls.filter(([input]) => !String(input).includes('.left-')).length).toBeLessThan(60);
  });

  it('stays for an object placed seconds ago, before the file is saved', async () => {
    const stored = file([]);
    jest.mocked(fetch).mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (!url.pathname.includes('/office/')) {
        return new Response(null, { status: 404, headers: { 'x-powered-by': 'Express' } });
      }
      return Response.json(url.searchParams.has('_wamCheck') ? stored : file([{ name: 'Exit' }]));
    });
    const response = await save(place, { slug: 'new' });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain('already have areas or objects');
  });
});
