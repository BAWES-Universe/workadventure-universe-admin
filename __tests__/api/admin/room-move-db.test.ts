/** Moving saved maps with a rename, on real Postgres: what is left written down is settled by where the place is now. */
import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { NextRequest } from 'next/server';
import { PATCH as patchRoom } from '@/app/api/admin/rooms/[id]/route';
import { PATCH as patchUniverse } from '@/app/api/admin/universes/[id]/route';
import { PATCH as patchWorld } from '@/app/api/admin/worlds/[id]/route';
import { finishRoomFileMoves, sendValueMoves } from '@/lib/room-move';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
jest.mock('@/lib/db', () => ({ get prisma() { return prisma; } }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const play = 'https://play.example.test';
const storage = 'https://storage.example.test';

run('moving maps with a rename on PostgreSQL', () => {
  let owner: { id: string };
  let moves: string[];
  let told: { path: string; body: unknown }[];
  let gameDown: boolean;
  beforeEach(async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env, PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: 'test',
      PLAY_URL: play, DEFAULT_DOMAIN: 'play.example.test',
    });
    moves = [];
    told = [];
    gameDown = false;
    // A map storage with no files of its own to look at, which says yes to a folder move.
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.origin === play) {
        if (gameDown) return new Response(null, { status: 503 });
        told.push({ path: url.pathname, body: JSON.parse(String(init!.body)) });
        return new Response('ok');
      }
      if (!String(input).endsWith('/move')) return new Response(null, { status: 404, headers: { 'x-powered-by': 'Express' } });
      const { source, destination } = JSON.parse(String(init!.body));
      if (source.startsWith('missing-')) return new Response('Source does not exist!', { status: 404 });
      moves.push(`${source} ${destination}`);
      return new Response(null);
    });
    owner = await prisma.user.create({ data: { uuid: randomUUID(), name: 'Move test' } });
  });
  afterEach(async () => {
    await prisma.user.delete({ where: { id: owner.id } });
    await prisma.roomFileMove.deleteMany();
    await prisma.roomValueMove.deleteMany();
    jest.restoreAllMocks();
  });
  afterAll(async () => prisma.$disconnect());

  async function places() {
    const universe = await prisma.universe.create({ data: { name: 'U', slug: randomUUID(), ownerId: owner.id } });
    const world = await prisma.world.create({ data: { name: 'W', slug: 'office', universeId: universe.id } });
    const room = await prisma.room.create({
      data: { name: 'Lounge', slug: 'lounge', worldId: world.id, mapUrl: `${play}/office.tmj` },
    });
    return {
      room: { id: room.id, address: `${universe.slug}/office/lounge`, route: patchRoom },
      world: { id: world.id, address: `${universe.slug}/office`, route: patchWorld },
      universe: { id: universe.id, address: universe.slug, route: patchUniverse },
    };
  }

  const kinds = ['room', 'world', 'universe'] as const;
  const rename = async (place: { id: string; route: unknown }, slug: string) => {
    const response = await (place.route as typeof patchRoom)(new NextRequest(`${play}/api/admin/x/${place.id}`, {
      method: 'PATCH', headers: { authorization: `Bearer ${process.env.ADMIN_API_TOKEN}` }, body: JSON.stringify({ slug }),
    }), { params: Promise.resolve({ id: place.id }) });
    expect(response.status).toBe(200);
  };

  it.each(kinds)('moves the folder of a renamed %s and leaves nothing written down', async (kind) => {
    const place = (await places())[kind];
    const next = kind === 'universe' ? randomUUID() : 'studio';
    await rename(place, next);
    const from = `play.example.test/${place.address}`;
    expect(moves).toEqual([`${from} ${from.slice(0, from.lastIndexOf('/') + 1)}${next}`]);
    expect(await prisma.roomFileMove.count()).toBe(0);
  });

  it.each(kinds)('moves the folder of a %s back when its rename did not go through', async (kind) => {
    const { id, address } = (await places())[kind];
    const from = `play.example.test/${address}`;
    await prisma.roomFileMove.create({ data: { kind, placeId: id, from, to: `${from}-new` } });
    expect(await finishRoomFileMoves(prisma)).toBe(1);
    expect(moves).toEqual([`${from}-new ${from}`]);
    expect(await prisma.roomFileMove.count()).toBe(0);
  });

  it('tells the game the new names of a renamed world and its rooms, and asks people inside to reload', async () => {
    const { world } = await places();
    const [universe] = world.address.split('/');
    await rename(world, 'studio');
    const room = { from: `/@/${universe}/office/lounge`, to: `/@/${universe}/studio/lounge` };
    expect(told).toEqual([
      { path: '/room/moved', body: { rooms: [room], groups: [{ from: `${universe}/office`, to: `${universe}/studio` }] } },
      { path: '/room/refresh', body: { roomId: `${play}${room.from}` } },
    ]);
    expect(await prisma.roomValueMove.count()).toBe(0);
  });

  it('tells the game later, in the order made, when it could not take a rename', async () => {
    const { room } = await places();
    const world = room.address.slice(0, room.address.lastIndexOf('/'));
    gameDown = true;
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await rename(room, 'first');
    await rename(room, 'second');
    expect(told).toEqual([]);
    gameDown = false;
    await sendValueMoves(prisma, play);
    expect(told.filter(call => call.path === '/room/moved').map(call => call.body)).toEqual([
      { rooms: [{ from: `/@/${room.address}`, to: `/@/${world}/first` }], groups: [] },
      { rooms: [{ from: `/@/${world}/first`, to: `/@/${world}/second` }], groups: [] },
    ]);
    expect(await prisma.roomValueMove.count()).toBe(0);
  });

  it('keeps it written down while map storage cannot be reached', async () => {
    const { id, address } = (await places()).room;
    const from = `play.example.test/${address}`;
    await prisma.roomFileMove.create({ data: { kind: 'room', placeId: id, from, to: `${from}-new` } });
    jest.mocked(fetch).mockRejectedValue(new Error('down'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await finishRoomFileMoves(prisma)).toBe(0);
    expect(await prisma.roomFileMove.count()).toBe(1);
  });
});
