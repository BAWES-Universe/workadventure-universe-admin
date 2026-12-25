import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { NextRequest } from 'next/server';
import { PATCH as switchMap } from '@/app/api/admin/rooms/[id]/route';
import { GET as visit } from '@/app/api/map/route';
import { discoveryBinding, reserveRoomAddress, retireRoomWams } from '@/lib/room-wam';

// Use one disposable connection pool for the fixtures and both route requests.
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
jest.mock('@/lib/db', () => ({ get prisma() { return prisma; } }));
jest.mock('@/lib/oidc', () => ({ validateAccessToken: jest.fn() }));
// Saving a room closed looks again at who is inside ten seconds later (lib/room-turn-away, tested on its own). Here that
// look would run after this file's environment is gone, which crashes Jest on Node 20.
jest.mock('@/lib/room-turn-away', () => ({ turnAwayThoseInside: jest.fn(), tellGameRoomRule: jest.fn() }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

run('room address reservations on PostgreSQL', () => {
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => prisma.$disconnect());

  it('opens both simultaneous visits when the second records the same existing file', async () => {
    const storage = 'https://storage.example.test';
    const play = 'https://play.example.test';
    jest.replaceProperty(process, 'env', {
      ...process.env, PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: 'test',
      PLAY_URL: play, DEFAULT_DOMAIN: 'play.example.test',
    });
    const owner = await prisma.user.create({ data: { uuid: randomUUID(), name: 'Visit test' } });
    try {
      const universe = await prisma.universe.create({ data: { name: 'Test', slug: randomUUID(), ownerId: owner.id } });
      const world = await prisma.world.create({ data: { name: 'Office', slug: 'office', universeId: universe.id } });
      const path = `${universe.slug}/office/lounge`;
      const wamUrl = `${storage}/play.example.test/${path}/map.wam`;
      const room = await prisma.room.create({ data: {
        name: 'Lounge', slug: 'lounge', worldId: world.id, mapUrl: play + '/office.tmj',
        wamUrl: wamUrl.replace(storage, 'https://old.example.test'),
      } });
      // Hold the first response until both requests have read the old link.
      let release!: () => void;
      const both = new Promise<void>(resolve => { release = resolve; });
      let reads = 0;
      jest.spyOn(global, 'fetch').mockImplementation(async () => {
        if (++reads === 2) release();
        await both;
        return Response.json({ maps: { [wamUrl.slice(storage.length + 1)]: {} } });
      });
      const open = () => visit(new NextRequest(`${play}/api/map?playUri=${play}/@/${path}`, {
        headers: { authorization: `Bearer ${process.env.ADMIN_API_TOKEN}` },
      }));
      const responses = await Promise.all([open(), open()]);
      expect(responses.map(r => r.status)).toEqual([200, 200]);
      for (const response of responses) expect((await response.json()).wamUrl).toBe(wamUrl);
      expect((await prisma.room.findUniqueOrThrow({ where: { id: room.id } })).wamUrl).toBe(wamUrl);
      expect(jest.mocked(fetch).mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET']);
    } finally {
      await prisma.user.delete({ where: { id: owner.id } });
    }
  });

  it('makes the room private before switching files, even if storage never confirms the result', async () => {
    const play = 'https://play.example.test';
    jest.replaceProperty(process, 'env', {
      ...process.env, PUBLIC_MAP_STORAGE_URL: 'https://storage.example.test', MAP_STORAGE_API_TOKEN: 'test',
      PLAY_URL: play, DEFAULT_DOMAIN: 'play.example.test',
    });
    const owner = await prisma.user.create({ data: { uuid: randomUUID(), name: 'Switch test' } });
    try {
      const universe = await prisma.universe.create({ data: { name: 'Test', slug: randomUUID(), ownerId: owner.id } });
      const world = await prisma.world.create({ data: { name: 'Office', slug: 'office', universeId: universe.id } });
      const room = await prisma.room.create({ data: {
        name: 'Lounge', slug: 'lounge', worldId: world.id, mapUrl: play + '/old.tmj', isPublic: true,
      } });
      const readRoom = () => prisma.room.findUniqueOrThrow({ where: { id: room.id } });
      const visibility: boolean[] = [];
      jest.spyOn(global, 'fetch').mockImplementation(async (_url, request) => {
        if (request?.method === 'HEAD') return new Response(null);
        // A separate database connection sees only committed visibility.
        if (request?.method === 'PATCH') visibility.push((await readRoom()).isPublic);
        return new Response(null, { status: 503 });
      });
      const result = await switchMap(new NextRequest(play + '/api/admin/rooms/' + room.id, {
        method: 'PATCH', headers: { authorization: 'Bearer ' + process.env.ADMIN_API_TOKEN },
        body: JSON.stringify({ mapUrl: play + '/private.tmj', isPublic: false }),
      }), { params: Promise.resolve({ id: room.id }) });
      expect(visibility).toEqual([false]);
      expect(result.status).toBe(503);
      expect((await result.json()).error).toContain('private');
      expect(await readRoom()).toMatchObject({ mapUrl: room.mapUrl, isPublic: false });
    } finally {
      await prisma.user.delete({ where: { id: owner.id } });
    }
  });

  it('lets a renamed room return to its address, and records a fallback only on an unchanged room', async () => {
    const storage = 'https://storage.example.test';
    const play = 'https://play.example.test';
    jest.replaceProperty(process, 'env', {
      ...process.env, PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: 'test',
      PLAY_URL: play, DEFAULT_DOMAIN: 'play.example.test',
    });
    const owner = await prisma.user.create({ data: { uuid: randomUUID(), name: 'Rename test' } });
    try {
      const universe = await prisma.universe.create({ data: { name: 'Test', slug: randomUUID(), ownerId: owner.id } });
      const world = await prisma.world.create({ data: { name: 'Office', slug: 'office', universeId: universe.id } });
      const room = await prisma.room.create({ data: {
        name: 'Lounge', slug: 'lounge', worldId: world.id, mapUrl: play + '/office.tmj',
      } });
      const lounge = `${storage}/play.example.test/${universe.slug}/office/lounge/map.wam`;
      const file = { mapUrl: room.mapUrl, vendor: {} as { orbit?: unknown } };
      jest.spyOn(global, 'fetch').mockImplementation(async (url, request) => {
        const found = String(url).split('?')[0] === lounge;
        if (!found) return new Response(null, { status: 404, headers: { 'x-powered-by': 'Express' } });
        if (request?.method === 'PATCH') {
          const [{ path, value }] = JSON.parse(String(request.body));
          if (path === '/vendor/orbit') file.vendor.orbit = value;
        }
        return request?.method === 'GET' ? Response.json(file) : new Response(null);
      });
      const rename = (slug: string) => switchMap(new NextRequest(play + '/api/admin/rooms/' + room.id, {
        method: 'PATCH', headers: { authorization: 'Bearer ' + process.env.ADMIN_API_TOKEN },
        body: JSON.stringify({ slug }),
      }), { params: Promise.resolve({ id: room.id }) });

      expect((await rename('typo')).status).toBe(200);
      expect(file.vendor.orbit).toEqual({ roomId: room.id, worldId: world.id });
      expect((await rename('lounge')).status).toBe(200);

      const current = await prisma.room.findUniqueOrThrow({ where: { id: room.id } });
      const names = ['office', universe.slug] as const;
      const where = (read: typeof current) => discoveryBinding(read, lounge, names[1], names[0], true);
      await expect(prisma.room.update({
        where: where({ ...current, updatedAt: new Date(0) }), data: { wamUrl: lounge },
      })).rejects.toMatchObject({ code: 'P2025' });
      await prisma.room.update({ where: where(current), data: { wamUrl: lounge } });
    } finally {
      await prisma.user.delete({ where: { id: owner.id } });
    }
  });

  it('does not let a replacement room take an address while the deleted room’s file is being moved', async () => {
    const play = 'https://play.example.test';
    jest.replaceProperty(process, 'env', {
      ...process.env, PUBLIC_MAP_STORAGE_URL: 'https://storage.example.test', MAP_STORAGE_API_TOKEN: 'test',
      PLAY_URL: play, DEFAULT_DOMAIN: 'play.example.test',
    });
    const owner = await prisma.user.create({ data: { uuid: randomUUID(), name: 'Delete test' } });
    try {
      const universe = await prisma.universe.create({ data: { name: 'Test', slug: randomUUID(), ownerId: owner.id } });
      const world = await prisma.world.create({ data: { name: 'Office', slug: 'office', universeId: universe.id } });
      // The deleted room never had a file. Hold its retirement at the storage check.
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      let reached!: () => void;
      const checking = new Promise<void>(resolve => { reached = resolve; });
      const files = new Set<string>();
      const moves: string[] = [];
      let first = true;
      jest.spyOn(global, 'fetch').mockImplementation(async (url, request) => {
        if (String(url).endsWith('/move')) {
          moves.push(String(request?.body));
          return new Response(null);
        }
        if (first) {
          first = false;
          reached();
          await held;
        }
        return new Response(null, { status: files.has(String(url)) ? 200 : 404, headers: { 'x-powered-by': 'Express' } });
      });
      const gone = { id: randomUUID(), slug: 'lounge', wamUrl: null };
      const retiring = retireRoomWams(prisma, universe.slug, world.slug, gone);
      await checking;
      let replaced = false;
      const replacing = reserveRoomAddress(prisma, universe.slug, world.slug, 'lounge', tx => tx.room.create({
        data: { name: 'Lounge', slug: 'lounge', worldId: world.id },
      })).then(() => {
        replaced = true;
        // Its first visit creates the file.
        files.add(`https://storage.example.test/play.example.test/${universe.slug}/office/lounge/map.wam`);
      });
      await new Promise(resolve => setTimeout(resolve, 500));
      expect(replaced).toBe(false);
      release();
      await Promise.all([retiring, replacing]);
      // A late or repeated retirement now finds the new room and leaves its file.
      await retireRoomWams(prisma, universe.slug, world.slug, gone);
      expect(moves).toEqual([]);
    } finally {
      await prisma.user.delete({ where: { id: owner.id } });
    }
  });

  it('rolls back the inserted room if the world was renamed after reading its address', async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env, PUBLIC_MAP_STORAGE_URL: 'https://storage.example.test', MAP_STORAGE_API_TOKEN: 'test',
      PLAY_URL: 'https://play.example.test', DEFAULT_DOMAIN: 'play.example.test',
    });
    jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { headers: { 'x-powered-by': 'Express' }, status: 404 }));
    const owner = await prisma.user.create({ data: { uuid: randomUUID(), name: 'Room test' } });
    try {
      const universe = await prisma.universe.create({ data: { name: 'Test', slug: randomUUID(), ownerId: owner.id } });
      const world = await prisma.world.create({ data: { name: 'Office', slug: 'office', universeId: universe.id } });
      await prisma.world.update({ where: { id: world.id }, data: { slug: 'renamed' } });

      const data = { name: 'Lounge', slug: 'lounge', worldId: world.id, mapUrl: 'https://maps.example.test/new.tmj' };
      let insertedId: string | undefined;
      await expect(reserveRoomAddress(prisma, universe.slug, world.slug, data.slug, async tx => {
        const room = await tx.room.create({ data });
        insertedId = room.id;
        return room;
      })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('world address changed') });

      expect(insertedId).toBeTruthy();
      expect(fetch).not.toHaveBeenCalled();
      expect(await prisma.room.findUnique({ where: { id: insertedId } })).toBeNull();

      // A retry with the current address can use the same unique (worldId, slug).
      const retry = await reserveRoomAddress(prisma, universe.slug, 'renamed', data.slug, tx => tx.room.create({ data }));
      expect(await prisma.room.findUnique({ where: { id: retry.id } })).toMatchObject(data);
    } finally {
      // The test owner's universe, world and any leftover rooms cascade on deletion.
      await prisma.user.delete({ where: { id: owner.id } });
    }
  });
});
