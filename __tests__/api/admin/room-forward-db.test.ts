/** Old room links after a rename, on real Postgres with the real routes. */
import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { NextRequest } from 'next/server';
import { GET as lookUp } from '@/app/api/admin/rooms/from-play-uri/route';
import { PATCH as patchRoom } from '@/app/api/admin/rooms/[id]/route';
import { POST as createRoom } from '@/app/api/admin/rooms/route';
import { PATCH as patchUniverse } from '@/app/api/admin/universes/[id]/route';
import { PATCH as patchWorld } from '@/app/api/admin/worlds/[id]/route';
import { GET as visit } from '@/app/api/map/route';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
jest.mock('@/lib/db', () => ({ get prisma() { return prisma; } }));
jest.mock('@/lib/oidc', () => ({ validateAccessToken: jest.fn(async (token: string) => (token === 'good' ? {} : null)) }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const play = 'https://play.example.test';
const storage = 'https://storage.example.test';

run('old room links on PostgreSQL', () => {
  let owner: { id: string };
  beforeEach(async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env, PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: 'test',
      PLAY_URL: play, DEFAULT_DOMAIN: 'play.example.test',
    });
    // Map storage with no files at all, so there is nothing to move and every address may change.
    jest.spyOn(global, 'fetch').mockImplementation(async (input) => (String(input).endsWith('/move')
      ? new Response('Source does not exist!', { status: 404 })
      : new Response(null, { status: 404, headers: { 'x-powered-by': 'Express' } })));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    owner = await prisma.user.create({ data: { uuid: randomUUID(), name: 'Link test' } });
  });
  afterEach(async () => {
    await prisma.user.delete({ where: { id: owner.id } });
    jest.restoreAllMocks();
  });
  afterAll(async () => prisma.$disconnect());

  async function place(isPublic = true) {
    const universe = await prisma.universe.create({ data: { name: 'U', slug: randomUUID(), ownerId: owner.id } });
    const world = await prisma.world.create({ data: { name: 'W', slug: 'office', universeId: universe.id } });
    const room = await prisma.room.create({
      data: { name: 'Lounge', slug: 'lounge', worldId: world.id, mapUrl: `${play}/office.tmj`, isPublic },
    });
    return { universe, world, room };
  }
  const admin = { authorization: `Bearer ${process.env.ADMIN_API_TOKEN}` };
  type Route = (request: NextRequest, context: { params: Promise<{ id: string }> }) => Promise<Response>;
  const rename = async (route: Route, id: string, slug: string) => {
    const response = await route(new NextRequest(`${play}/api/admin/x/${id}`, {
      method: 'PATCH', headers: admin, body: JSON.stringify({ slug }),
    }), { params: Promise.resolve({ id }) });
    expect(response.status).toBe(200);
  };
  const open = async (path: string, token = '') => (await visit(new NextRequest(
    `${play}/api/map?playUri=${encodeURIComponent(`${play}/@/${path}`)}${token && `&authToken=${token}`}`,
    { headers: admin },
  ))).json();

  it('sends an old link on through a room, world and universe rename, keeping the door in it', async () => {
    const { universe, world, room } = await place();
    const old = `${universe.slug}/office/lounge`;
    await rename(patchRoom, room.id, 'den');
    expect(await open(`${old}#door`)).toEqual({ redirectUrl: `${play}/@/${universe.slug}/office/den#door` });

    await rename(patchWorld, world.id, 'studio');
    const next = randomUUID();
    await rename(patchUniverse, universe.id, next);
    // The first link and the ones in between all lead straight to where the room is now.
    for (const path of [old, `${universe.slug}/office/den`, `${universe.slug}/studio/den`]) {
      expect(await open(path)).toEqual({ redirectUrl: `${play}/@/${next}/studio/den` });
    }
    const found = await lookUp(new NextRequest(
      `${play}/api/admin/rooms/from-play-uri?playUri=${encodeURIComponent(`${play}/@/${old}`)}`, { headers: admin }));
    expect(found.status).toBe(200);
    expect((await found.json()).id).toBe(room.id);
  });

  it('gives the address to a new room that takes it, and drops it with a deleted room', async () => {
    const { universe, world, room } = await place();
    const old = `${universe.slug}/office/lounge`;
    await rename(patchRoom, room.id, 'den');
    const created = await createRoom(new NextRequest(`${play}/api/admin/rooms`, {
      method: 'POST', headers: admin,
      body: JSON.stringify({ worldId: world.id, slug: 'lounge', name: 'New lounge', mapUrl: `${play}/office.tmj` }),
    }));
    expect(created.status).toBe(201);
    const { id } = await created.json();
    expect(await prisma.roomForward.count({ where: { roomId: room.id } })).toBe(0);
    // The new room leaving again takes the link with it: it never goes back to the earlier one.
    await rename(patchRoom, id, 'kitchen');
    expect(await open(old)).toEqual({ redirectUrl: `${play}/@/${universe.slug}/office/kitchen` });
    await prisma.room.delete({ where: { id } });
    expect((await open(old)).redirectUrl).toBeUndefined();
  });

  it('tells somebody who has not signed in nothing about where a members-only room went', async () => {
    const { universe, room } = await place(false);
    const old = `${universe.slug}/office/lounge`;
    await rename(patchRoom, room.id, 'den');
    const anonymous = await open(old, 'made-up');
    expect(anonymous).toMatchObject({ authenticationMandatory: true, policy: 'private' });
    expect(JSON.stringify(anonymous)).not.toContain('den');
    expect(await open(old, 'good')).toEqual({ redirectUrl: `${play}/@/${universe.slug}/office/den` });
  });
});
