import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { NextRequest } from 'next/server';
import { PATCH as switchMap } from '@/app/api/admin/rooms/[id]/route';
import { DELETE as deleteUniverse, PATCH as patchUniverse } from '@/app/api/admin/universes/[id]/route';
import { DELETE as deleteWorld, PATCH as patchWorld } from '@/app/api/admin/worlds/[id]/route';
import { GET as visit } from '@/app/api/map/route';
import { discoveryBinding, reserveRoomAddress, retireRoomWams } from '@/lib/room-wam';

/** map-storage's move: a file, or everything in a folder. */
function moveIn(files: Map<string, string>, storage: string, body: string) {
  const { source, destination } = JSON.parse(body) as { source: string; destination: string };
  const from = `${storage}/${source}`;
  const moved = [...files.keys()].filter(key => key === from || key.startsWith(`${from}/`));
  if (!moved.length) return new Response('Source does not exist!', { status: 404 });
  for (const key of moved) {
    files.set(`${storage}/${destination}${key.slice(from.length)}`, files.get(key)!);
    files.delete(key);
  }
  return new Response(null);
}
// The move of the folder itself, not the question whether this map-storage saves before it moves.
const movesFolder = (url: string, _method: string, body: string) => url.endsWith('/move') && !body.includes('missing-');

// Use one disposable connection pool for the fixtures and both route requests.
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
jest.mock('@/lib/db', () => ({ get prisma() { return prisma; } }));
jest.mock('@/lib/oidc', () => ({ validateAccessToken: jest.fn() }));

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
      // Renamed while that was still allowed: its file stayed at the old address, marked as its own.
      const room = await prisma.room.create({ data: {
        name: 'Lounge', slug: 'typo', worldId: world.id, mapUrl: play + '/office.tmj',
      } });
      const lounge = `${storage}/play.example.test/${universe.slug}/office/lounge/map.wam`;
      const file = { mapUrl: room.mapUrl, vendor: { orbit: { roomId: room.id, worldId: world.id } } };
      jest.spyOn(global, 'fetch').mockImplementation(async (url, request) => {
        // Nothing is left at the address the room is leaving.
        if (String(url).endsWith('/move')) return new Response('Source does not exist!', { status: 404 });
        const found = String(url).split('?')[0] === lounge;
        if (!found) return new Response(null, { status: 404, headers: { 'x-powered-by': 'Express' } });
        return request?.method === 'GET' ? Response.json(file) : new Response(null);
      });
      const rename = (slug: string) => switchMap(new NextRequest(play + '/api/admin/rooms/' + room.id, {
        method: 'PATCH', headers: { authorization: 'Bearer ' + process.env.ADMIN_API_TOKEN },
        body: JSON.stringify({ slug }),
      }), { params: Promise.resolve({ id: room.id }) });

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

  const renames = { universe: patchUniverse, world: patchWorld, room: switchMap } as const;

  it.each(['universe', 'world', 'room'] as const)(
    'keeps a first visit and a new %s address from leaving a map behind', async (kind) => {
      const storage = 'https://storage.example.test';
      const play = 'https://play.example.test';
      jest.replaceProperty(process, 'env', {
        ...process.env, PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: 'test',
        PLAY_URL: play, DEFAULT_DOMAIN: 'play.example.test',
      });
      const owner = await prisma.user.create({ data: { uuid: randomUUID(), name: 'Race test' } });
      try {
        const universe = await prisma.universe.create({ data: { name: 'Test', slug: randomUUID(), ownerId: owner.id } });
        const world = await prisma.world.create({ data: { name: 'Office', slug: 'office', universeId: universe.id } });
        const room = await prisma.room.create({ data: {
          name: 'Lounge', slug: 'lounge', worldId: world.id, mapUrl: play + '/office.tmj',
        } });
        const id = { universe: universe.id, world: world.id, room: room.id }[kind];
        const rename = () => renames[kind](new NextRequest(`${play}/api/admin/${kind}s/${id}`, {
          method: 'PATCH', headers: { authorization: 'Bearer ' + process.env.ADMIN_API_TOKEN },
          body: JSON.stringify({ slug: randomUUID() }),
        }), { params: Promise.resolve({ id }) });
        const address = `${universe.slug}/office/lounge`;
        const visitRoom = () => visit(new NextRequest(`${play}/api/map?playUri=${play}/@/${address}`, {
          headers: { authorization: `Bearer ${process.env.ADMIN_API_TOKEN}` },
        }));
        const current = `${storage}/play.example.test/${address}/map.wam`;
        const files = new Map<string, string>();

        // One request is held inside storage while it keeps its database lock; the other must wait for it.
        const hold = (matches: (url: string, method: string, body: string) => boolean, after = false) => {
          let release!: () => void;
          const held = new Promise<void>(resolve => { release = resolve; });
          let reached!: () => void;
          const inside = new Promise<void>(resolve => { reached = resolve; });
          let waiting = true;
          jest.spyOn(global, 'fetch').mockImplementation(async (url, request) => {
            const method = request?.method ?? 'GET';
            const key = String(url).split('?')[0];
            if (key.endsWith('/maps')) return Response.json({ maps: {} });
            const holds = waiting && matches(key, method, String(request?.body ?? ''));
            const wait = async () => {
              waiting = false;
              reached();
              await held;
            };
            if (holds && !after) await wait();
            const answer = () => {
              if (key === `${storage}/move`) return moveIn(files, storage, String(request!.body));
              if (method === 'PUT') files.set(key, String(request!.body));
              const found = files.get(key);
              return found === undefined
                ? new Response(null, { status: 404, headers: { 'x-powered-by': 'Express' } })
                : new Response(method === 'GET' ? found : null);
            };
            const response = answer();
            if (holds && after) await wait();
            return response;
          });
          return { release, inside };
        };
        const settles = async (request: Promise<unknown>) => {
          let done = false;
          void request.then(() => { done = true; });
          await new Promise(resolve => setTimeout(resolve, 500));
          return done;
        };

        // The visit is first: the rename waits for the new map, then takes it along.
        const creating = hold((_url, method) => method === 'PUT');
        const visiting = visitRoom();
        await creating.inside;
        const late = rename();
        expect(await settles(late)).toBe(false);
        creating.release();
        await visiting;
        expect((await late).status).toBe(200);
        expect([...files.keys()]).toEqual([expect.stringMatching(/\/map\.wam$/)]);
        expect([...files.keys()]).not.toContain(current);
        expect((await prisma.room.findUniqueOrThrow({ where: { id: room.id } })).wamUrl).toBeNull();

        // Back at the old address with an empty map. This time a visit arrives after the map has moved and
        // before the new address is committed: it must create nothing under the address that is being left.
        await prisma.universe.update({ where: { id: universe.id }, data: { slug: universe.slug } });
        await prisma.world.update({ where: { id: world.id }, data: { slug: 'office' } });
        await prisma.room.update({ where: { id: room.id }, data: { slug: 'lounge', wamUrl: current } });
        files.clear();
        files.set(current, JSON.stringify({ areas: [], entities: {} }));
        const moved = hold(movesFolder, true);
        const renaming = rename();
        await moved.inside;
        const visitor = visitRoom();
        expect(await settles(visitor)).toBe(false);
        moved.release();
        expect((await renaming).status).toBe(200);
        expect((await (await visitor).json()).code).toBe('ROOM_CHANGED');
        expect(files.has(current)).toBe(false);
      } finally {
        await prisma.user.delete({ where: { id: owner.id } });
      }
    }, 30_000);

  it('refuses a world rename that began before its universe was renamed', async () => {
    const storage = 'https://storage.example.test';
    const play = 'https://play.example.test';
    jest.replaceProperty(process, 'env', {
      ...process.env, PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: 'test',
      PLAY_URL: play, DEFAULT_DOMAIN: 'play.example.test',
    });
    const owner = await prisma.user.create({ data: { uuid: randomUUID(), name: 'Race test' } });
    try {
      const universe = await prisma.universe.create({ data: { name: 'Test', slug: randomUUID(), ownerId: owner.id } });
      const world = await prisma.world.create({ data: { name: 'Office', slug: 'office', universeId: universe.id } });
      await prisma.room.create({ data: { name: 'Lounge', slug: 'lounge', worldId: world.id, mapUrl: play + '/a.tmj' } });
      const rename = (kind: 'universe' | 'world', id: string) => renames[kind](
        new NextRequest(`${play}/api/admin/${kind}s/${id}`, {
          method: 'PATCH', headers: { authorization: 'Bearer ' + process.env.ADMIN_API_TOKEN },
          body: JSON.stringify({ slug: randomUUID() }),
        }), { params: Promise.resolve({ id }) });
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      let reached!: () => void;
      const inside = new Promise<void>(resolve => { reached = resolve; });
      // The universe rename is held while it looks for maps, with its locks taken.
      jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
        reached();
        await held;
        return String(url).endsWith('/move')
          ? new Response('Source does not exist!', { status: 404 })
          : new Response(null, { status: 404, headers: { 'x-powered-by': 'Express' } });
      });

      const first = rename('universe', universe.id);
      await inside;
      const second = rename('world', world.id);
      await new Promise(resolve => setTimeout(resolve, 500));
      release();
      expect((await first).status).toBe(200);
      const refused = await second;
      expect(refused.status).toBe(409);
      expect((await refused.json()).error).toBe(
        'Someone else changed this world. What you typed is still here. Copy it first, then reload.');
      expect((await prisma.world.findUniqueOrThrow({ where: { id: world.id } })).slug).toBe('office');
    } finally {
      await prisma.user.delete({ where: { id: owner.id } });
    }
  }, 30_000);

  // A world with one room that was opened and left empty, and a storage that can hold one request of the rename.
  async function emptyRoomWorld(run: (at: {
    universe: { id: string }; world: { id: string }; room: { id: string }; url: string; files: Map<string, string>;
    rename: () => Promise<Response>; visitRoom: () => Promise<Response>;
    hold: (matches: (url: string, method: string, body: string) => boolean, after?: boolean) =>
      { inside: Promise<void>; release: () => void };
  }) => Promise<void>) {
    const storage = 'https://storage.example.test';
    const play = 'https://play.example.test';
    jest.replaceProperty(process, 'env', {
      ...process.env, PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: 'test',
      PLAY_URL: play, DEFAULT_DOMAIN: 'play.example.test',
    });
    const owner = await prisma.user.create({ data: { uuid: randomUUID(), name: 'Race test' } });
    try {
      const universe = await prisma.universe.create({ data: { name: 'Test', slug: randomUUID(), ownerId: owner.id } });
      const world = await prisma.world.create({ data: { name: 'Office', slug: 'office', universeId: universe.id } });
      const room = await prisma.room.create({ data: {
        name: 'Lounge', slug: 'lounge', worldId: world.id, mapUrl: play + '/office.tmj',
      } });
      const address = `${universe.slug}/office/lounge`;
      const url = `${storage}/play.example.test/${address}/map.wam`;
      const files = new Map([[url, JSON.stringify({ areas: [], entities: {} })]]);
      const headers = { authorization: 'Bearer ' + process.env.ADMIN_API_TOKEN };
      const hold = (matches: (url: string, method: string, body: string) => boolean, after = false) => {
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        let reached!: () => void;
        const inside = new Promise<void>(resolve => { reached = resolve; });
        let waiting = true;
        jest.spyOn(global, 'fetch').mockImplementation(async (input, request) => {
          const method = request?.method ?? 'GET';
          const key = String(input).split('?')[0];
          const holds = waiting && matches(key, method, String(request?.body ?? ''));
          const wait = async () => {
            waiting = false;
            reached();
            await held;
          };
          if (holds && !after) await wait();
          const answer = () => {
            if (key === `${storage}/maps`) return Response.json({ maps: {} });
            if (key === `${storage}/move`) return moveIn(files, storage, String(request!.body));
            const found = files.get(key);
            return found === undefined
              ? new Response(null, { status: 404, headers: { 'x-powered-by': 'Express' } })
              : new Response(method === 'GET' ? found : null);
          };
          const response = answer();
          if (holds && after) await wait();
          return response;
        });
        return { inside, release };
      };
      await run({
        universe, world, room, url, files, hold,
        rename: () => patchWorld(new NextRequest(`${play}/api/admin/worlds/${world.id}`, {
          method: 'PATCH', headers, body: JSON.stringify({ slug: randomUUID() }),
        }), { params: Promise.resolve({ id: world.id }) }),
        visitRoom: () => visit(new NextRequest(`${play}/api/map?playUri=${play}/@/${address}`, { headers })),
      });
    } finally {
      await prisma.user.delete({ where: { id: owner.id } });
    }
  }

  it('does not store the old map link for a visit that found the file while the address changed', async () => {
    await emptyRoomWorld(async ({ room, rename, visitRoom, hold }) => {
      // Held before the file moves, where a visit still finds it.
      const moving = hold(movesFolder);
      const renaming = rename();
      await moving.inside;
      const visiting = visitRoom();
      await new Promise(resolve => setTimeout(resolve, 500));
      moving.release();
      expect((await renaming).status).toBe(200);
      expect((await (await visiting).json()).code).toBe('ROOM_CHANGED');
      expect((await prisma.room.findUniqueOrThrow({ where: { id: room.id } })).wamUrl).toBeNull();
    });
  }, 30_000);

  it('never hands a visit the old link when the rename holds its lock longer than the visit can wait', async () => {
    await emptyRoomWorld(async ({ url, files, rename, visitRoom, hold }) => {
      // Held after the file has moved, where the rename still has time.
      const moved = hold(movesFolder, true);
      const renaming = rename();
      await moved.inside;
      // As a visit that looked a moment before the move would find it.
      files.set(url, JSON.stringify({ areas: [], entities: {} }));
      const visiting = visitRoom();
      // Past the visit's transaction limit, within the rename's.
      await new Promise(resolve => setTimeout(resolve, 11_000));
      moved.release();
      const answer = await (await visiting).json();
      expect(['WAM_NOT_READY', 'ROOM_CHANGED']).toContain(answer.code);
      expect(answer.wamUrl).toBeUndefined();
      expect((await renaming).status).toBe(200);
    });
  }, 40_000);

  it('does not hand out a stored link whose file the address change then took away', async () => {
    await emptyRoomWorld(async ({ room, url, files, rename, visitRoom, hold }) => {
      await prisma.room.update({ where: { id: room.id }, data: { wamUrl: url } });
      const moved = hold(movesFolder, true);
      const renaming = rename();
      await moved.inside;
      // As a visit that looked a moment before the move would find it.
      files.set(url, JSON.stringify({ areas: [], entities: {} }));
      const visiting = visitRoom();
      await new Promise(resolve => setTimeout(resolve, 500));
      moved.release();
      const answer = await (await visiting).json();
      expect(answer.code).toBe('ROOM_CHANGED');
      expect((await renaming).status).toBe(200);
    });
  }, 30_000);

  it.each(['world', 'universe'] as const)(
    'deletes a %s while a world in it changes address, without either request failing', async (kind) => {
      await emptyRoomWorld(async (at) => {
        const moving = at.hold(movesFolder);
        const renaming = at.rename();
        await moving.inside;
        const id = at[kind].id;
        const deleting = { world: deleteWorld, universe: deleteUniverse }[kind](
          new NextRequest(`https://play.example.test/api/admin/${kind}s/${id}`, {
            method: 'DELETE', headers: { authorization: 'Bearer ' + process.env.ADMIN_API_TOKEN },
          }), { params: Promise.resolve({ id }) });
        await new Promise(resolve => setTimeout(resolve, 500));
        moving.release();
        expect((await renaming).status).toBe(200);
        expect((await deleting).status).toBe(200);
      });
    }, 30_000);
});
