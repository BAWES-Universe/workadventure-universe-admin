/**
 * Which rooms each lookup names, on real PostgreSQL: a room is private when it, its world or its universe is.
 */
import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { NextRequest } from 'next/server';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
jest.mock('@/lib/db', () => ({ get prisma() { return prisma; } }));

let session: { id: string; uuid: string; email: null; isSuperAdmin: boolean } | null = null;
jest.mock('@/lib/auth-session', () => ({
  getSessionUser: jest.fn(async () => session),
  requireSession: jest.fn(async () => {
    if (!session) throw new Error('Unauthorized');
    return session;
  }),
}));

import { GET as roomsOfMap } from '@/app/api/admin/templates/maps/[id]/rooms/route';
import { GET as fromPlayUri } from '@/app/api/admin/rooms/from-play-uri/route';
import { GET as worldAnalytics } from '@/app/api/admin/analytics/worlds/[id]/route';
import { GET as universeAnalytics } from '@/app/api/admin/analytics/universes/[id]/route';
import { POST as toggleStar } from '@/app/api/admin/rooms/[id]/favorite/route';
import { GET as starredRooms } from '@/app/api/admin/stars/rooms/route';
import { GET as roomAnalytics } from '@/app/api/admin/analytics/rooms/[id]/route';
import { GET as previousRoom } from '@/app/api/admin/rooms/previous/route';
import { GET as roomById } from '@/app/api/admin/rooms/[id]/route';
import { GET as worldById } from '@/app/api/admin/worlds/[id]/route';
import { GET as recentRooms } from '@/app/api/admin/rooms/recent/route';
import { GET as roomList } from '@/app/api/admin/rooms/route';
import { PATCH as editRoom, DELETE as deleteRoom } from '@/app/api/admin/rooms/[id]/route';
import { GET as managedWorlds } from '@/app/api/admin/worlds/managed/route';
import { GET as worldMembers } from '@/app/api/admin/worlds/[id]/members/route';
import { GET as reportSummary } from '@/app/api/admin/reports/summary/route';
import { placeNames } from '@/lib/friends';
import { computeUsedIn } from '@/lib/role-used-in';
import { canManageRoom, canManageWorld, canManageWorldMembers } from '@/lib/access-scope';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

run('room lookups on PostgreSQL', () => {
  const tag = randomUUID().slice(0, 8);
  const users: Record<'owner' | 'member' | 'stranger', string> = { owner: '', member: '', stranger: '' };
  const rooms: Record<'open' | 'closed' | 'inClosedWorld' | 'inClosedUniverse', { id: string; path: string }> = {
    open: { id: '', path: '' },
    closed: { id: '', path: '' },
    inClosedWorld: { id: '', path: '' },
    inClosedUniverse: { id: '', path: '' },
  };
  let universeId = '';
  let closedWorldId = '';
  let openWorldId = '';
  let categoryId = '';
  let mapId = '';

  const as = (who: keyof typeof users | null) => {
    session = who ? { id: users[who], uuid: `uuid-${who}-${tag}`, email: null, isSuperAdmin: false } : null;
  };
  const request = (path: string, method = 'GET') => new NextRequest(`http://orbit.test${path}`, { method });
  const params = (id: string) => ({ params: Promise.resolve({ id }) });
  const names = (list: Array<{ name: string } | null | undefined>) =>
    [...new Set(list.flatMap((row) => (row ? [row.name] : [])))].sort();

  beforeAll(async () => {
    for (const who of Object.keys(users) as Array<keyof typeof users>) {
      users[who] = (await prisma.user.create({ data: { uuid: `uuid-${who}-${tag}`, name: who } })).id;
    }
    const category = await prisma.roomTemplateCategory.create({ data: { slug: `c-${tag}`, name: 'Category' } });
    categoryId = category.id;
    const template = await prisma.roomTemplate.create({ data: { categoryId, slug: `t-${tag}`, name: 'Template' } });
    mapId = (
      await prisma.roomTemplateMap.create({
        data: { templateId: template.id, slug: 'map', name: 'Map', mapUrl: 'https://maps.test/map.tmj' },
      })
    ).id;

    const make = async (name: string, isPublic: boolean) =>
      prisma.universe.create({ data: { name, slug: `${name}-${tag}`, ownerId: users.owner, isPublic } });
    const universe = await make('universe', true);
    const closedUniverse = await make('closeduniverse', false);
    universeId = universe.id;

    const world = async (name: string, inUniverse: string, isPublic: boolean) =>
      prisma.world.create({ data: { name, slug: name, universeId: inUniverse, isPublic } });
    const openWorld = await world('openworld', universe.id, true);
    const closedWorld = await world('closedworld', universe.id, false);
    const farWorld = await world('farworld', closedUniverse.id, true);
    openWorldId = openWorld.id;
    closedWorldId = closedWorld.id;
    for (const worldId of [openWorld.id, closedWorld.id, farWorld.id]) {
      await prisma.worldMember.create({ data: { userId: users.member, worldId, tags: ['member'] } });
    }

    const room = async (
      key: keyof typeof rooms,
      at: { id: string; slug: string },
      universeSlug: string,
      isPublic: boolean,
    ) => {
      const created = await prisma.room.create({
        data: { name: key, slug: key.toLowerCase(), worldId: at.id, isPublic, templateMapId: mapId },
      });
      rooms[key] = { id: created.id, path: `${universeSlug}/${at.slug}/${created.slug}` };
    };
    await room('open', openWorld, universe.slug, true);
    await room('closed', openWorld, universe.slug, false);
    await room('inClosedWorld', closedWorld, universe.slug, true);
    await room('inClosedUniverse', farWorld, closedUniverse.slug, true);

    for (const [key, { id }] of Object.entries(rooms)) {
      const { worldId, world: { universeId: inUniverse, slug: worldSlug, universe: { slug: universeSlug } } } =
        await prisma.room.findUniqueOrThrow({
          where: { id },
          select: { worldId: true, world: { select: { slug: true, universeId: true, universe: { select: { slug: true } } } } },
        });
      await prisma.roomAccess.create({
        data: {
          ipAddress: '203.0.113.1', universeId: inUniverse, worldId, roomId: id, universeSlug, worldSlug,
          roomSlug: key.toLowerCase(), playUri: 'https://play.test',
        },
      });
    }
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: Object.values(users) } } });
    await prisma.roomTemplateCategory.deleteMany({ where: { id: categoryId } });
    await prisma.$disconnect();
  });

  it.each(['created', 'accesses', 'stars'])('lists only public rooms of a template map, sorted by %s', async (sortBy) => {
    as(null);
    const body = await (await roomsOfMap(request(`/x?sortBy=${sortBy}`), params(mapId))).json();

    expect(names(body.rooms)).toEqual(['open']);
    expect(body.pagination.total).toBe(1);
  });

  it('answers a play link to a private room only for its members and the owner', async () => {
    const ask = (key: keyof typeof rooms) =>
      fromPlayUri(request(`/x?playUri=${encodeURIComponent(`https://play.test/@/${rooms[key].path}`)}`));
    for (const key of ['closed', 'inClosedWorld', 'inClosedUniverse'] as const) {
      as('stranger');
      expect([key, (await ask(key)).status]).toEqual([key, 404]);
      as('member');
      expect([key, (await ask(key)).status]).toEqual([key, 200]);
      as('owner');
      expect([key, (await ask(key)).status]).toEqual([key, 200]);
    }
    as('stranger');
    expect((await ask('open')).status).toBe(200);
  });

  it('names no private room, or private world, in analytics to a stranger', async () => {
    as('stranger');
    const universe = await (await universeAnalytics(request('/x'), params(universeId))).json();
    expect(names(universe.recentActivity.map((row: { room?: { name: string } }) => row.room))).toEqual(['open']);
    expect(names(universe.recentActivity.map((row: { world?: { name: string } }) => row.world))).toEqual(['openworld']);
    expect(universe.mostActiveWorld.name).toBe('openworld');

    const closed = await (await worldAnalytics(request('/x'), params(closedWorldId))).json();
    expect(closed.recentActivity).toEqual([]);
    expect(closed.mostActiveRoom).toBeNull();
    const open = await (await worldAnalytics(request('/x'), params(openWorldId))).json();
    expect(names(open.recentActivity.map((row: { room?: { name: string } }) => row.room))).toEqual(['open']);
  });

  it('still names them in analytics to a member', async () => {
    as('member');
    const universe = await (await universeAnalytics(request('/x'), params(universeId))).json();

    expect(names(universe.recentActivity.map((row: { room?: { name: string } }) => row.room))).toEqual([
      'closed',
      'inClosedWorld',
      'open',
    ]);
  });

  it('keeps a stranger from starring a private room, and lists no star on one they may not see', async () => {
    as('stranger');
    expect((await toggleStar(request('/x', 'POST'), params(rooms.closed.id))).status).toBe(404);

    // A star kept from before, or from before leaving the world
    const closedRoom = await prisma.room.findUniqueOrThrow({ where: { id: rooms.closed.id }, select: { worldId: true } });
    await prisma.favorite.create({
      data: { userId: users.stranger, roomId: rooms.closed.id, worldId: closedRoom.worldId, universeId },
    });
    expect((await (await starredRooms(request('/x'))).json()).rooms).toEqual([]);

    as('member');
    expect((await toggleStar(request('/x', 'POST'), params(rooms.closed.id))).status).toBe(200);
    expect(names((await (await starredRooms(request('/x'))).json()).rooms)).toEqual(['closed']);
  });

  it('gives no visit counts of a private room by id to a stranger', async () => {
    as('stranger');
    for (const key of ['closed', 'inClosedWorld', 'inClosedUniverse'] as const) {
      expect([key, (await roomAnalytics(request('/x'), params(rooms[key].id))).status]).toEqual([key, 404]);
    }
    as('member');
    expect((await roomAnalytics(request('/x'), params(rooms.closed.id))).status).toBe(200);
  });

  it('names a friend’s private room only to somebody who may go in', async () => {
    const link = (key: keyof typeof rooms) => `https://play.test/@/${rooms[key].path}`;
    const links = [link('open'), link('closed')];
    const of = async (who: keyof typeof users | null) => {
      const places = await placeNames(links, who ? `uuid-${who}-${tag}` : undefined);
      return links.map((uri) => places[uri]?.room);
    };

    expect(await of(null)).toEqual(['open', 'Private room']);
    expect(await of('stranger')).toEqual(['open', 'Private room']);
    expect(await of('member')).toEqual(['open', 'closed']);
    expect(await of('owner')).toEqual(['open', 'closed']);
  });

  it('leaves a room since closed to them out of the previous location', async () => {
    const { worldId } = await prisma.room.findUniqueOrThrow({ where: { id: rooms.closed.id }, select: { worldId: true } });
    await prisma.roomAccess.create({
      data: {
        userId: users.stranger, userUuid: `uuid-stranger-${tag}`, ipAddress: '203.0.113.2', universeId, worldId,
        roomId: rooms.closed.id, universeSlug: 'u', worldSlug: 'w', roomSlug: 'closed', playUri: 'https://play.test',
      },
    });
    const ask = async () => (await previousRoom(request(`/x?currentRoomId=${rooms.open.id}`))).json();
    as('stranger');
    expect(await ask()).toEqual({ room: null });
    await prisma.worldMember.create({ data: { userId: users.stranger, worldId, tags: ['member'] } });
    expect((await ask()).room.name).toBe('closed');
    await prisma.worldMember.delete({ where: { userId_worldId: { userId: users.stranger, worldId } } });
  });

  it('treats a banned member as a stranger to the private rooms there', async () => {
    const ban = await prisma.ban.create({ data: { userId: users.member, worldId: openWorldId } });
    as('member');
    expect((await roomAnalytics(request('/x'), params(rooms.closed.id))).status).toBe(404);
    expect((await roomAnalytics(request('/x'), params(rooms.inClosedWorld.id))).status).toBe(200);
    await prisma.ban.delete({ where: { id: ban.id } });
    expect((await roomAnalytics(request('/x'), params(rooms.closed.id))).status).toBe(200);
  });

  it.each(['world', 'universe'] as const)('shows somebody banned from the %s nothing private there, though still a member', async (scope) => {
    const visits = await Promise.all(
      (['open', 'closed'] as const).map(async (key) => {
        const { worldId } = await prisma.room.findUniqueOrThrow({ where: { id: rooms[key].id }, select: { worldId: true } });
        return prisma.roomAccess.create({
          data: {
            userId: users.member, userUuid: `uuid-member-${tag}`, ipAddress: '203.0.113.3', universeId, worldId,
            roomId: rooms[key].id, universeSlug: 'u', worldSlug: 'w', roomSlug: key, playUri: 'https://play.test',
          },
        });
      }),
    );
    const recent = async () => names((await (await recentRooms(request('/x?limit=10'))).json()).rooms.map((row: { roomName: string }) => ({ name: row.roomName })));
    const inWorld = async () => names((await (await worldById(request('/x'), params(openWorldId))).json()).rooms);
    const byId = async () => (await roomById(request('/x'), params(rooms.closed.id))).status;

    as('member');
    expect([await byId(), await inWorld(), await recent()]).toEqual([200, ['closed', 'open'], ['closed', 'open']]);

    const ban = await prisma.ban.create({
      data: { userId: users.member, ...(scope === 'world' ? { worldId: openWorldId } : { universeId }) },
    });
    expect([await byId(), await inWorld(), await recent()]).toEqual([404, ['open'], ['open']]);

    await prisma.ban.update({ where: { id: ban.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect([await byId(), await inWorld(), await recent()]).toEqual([200, ['closed', 'open'], ['closed', 'open']]);

    await prisma.ban.delete({ where: { id: ban.id } });
    await prisma.roomAccess.deleteMany({ where: { id: { in: visits.map((visit) => visit.id) } } });
  });

  it('leaves a banned world admin nothing to list or change there', async () => {
    const membership = { userId_worldId: { userId: users.member, worldId: openWorldId } };
    await prisma.worldMember.update({ where: membership, data: { tags: ['admin'] } });
    const listed = async () => names((await (await roomList(request(`/x?worldId=${openWorldId}`))).json()).rooms ?? []);
    const managed = async () => names((await (await managedWorlds(request('/x'))).json()).worlds).includes('openworld');
    const manages = async () =>
      Promise.all([canManageWorld(users.member, openWorldId), canManageWorldMembers(users.member, openWorldId), canManageRoom(users.member, rooms.closed.id)]);

    as('member');
    expect([await listed(), await managed(), await manages()]).toEqual([['closed', 'open'], true, [true, true, true]]);

    const ban = await prisma.ban.create({ data: { userId: users.member, worldId: openWorldId } });
    expect([await listed(), await managed(), await manages()]).toEqual([[], false, [false, false, false]]);
    // A ban from everywhere takes the worlds they admin too; the card of waiting reports follows either ban
    await prisma.report.create({
      data: { worldId: openWorldId, reportedUuid: `bad-${tag}`, reporterUuid: `good-${tag}`, comment: 'waiting' },
    });
    const waiting = async () => (await (await reportSummary(request('/x'))).json()).total;
    expect(await waiting()).toBe(0);
    const everywhere = await prisma.ban.create({ data: { userId: users.member } });
    expect([await managed(), await waiting()]).toEqual([false, 0]);
    await prisma.ban.delete({ where: { id: everywhere.id } });

    const patch = new NextRequest('http://orbit.test/x', { method: 'PATCH', body: JSON.stringify({ name: 'renamed' }) });
    expect((await editRoom(patch, params(rooms.closed.id))).status).toBe(403);
    expect((await deleteRoom(request('/x', 'DELETE'), params(rooms.closed.id))).status).toBe(403);
    expect((await worldMembers(request('/x'), params(closedWorldId))).status).toBe(200);
    expect((await prisma.room.findUniqueOrThrow({ where: { id: rooms.closed.id } })).name).toBe('closed');

    await prisma.ban.delete({ where: { id: ban.id } });
    expect(await waiting()).toBe(1);
    await prisma.report.deleteMany({ where: { worldId: openWorldId } });
    await prisma.worldMember.update({ where: membership, data: { tags: ['member'] } });
  });

  it('hides a private world’s members and its rooms under a role from a banned member', async () => {
    // Everyone reaches every world, so what is named is only what the viewer may see
    const usedIn = async () =>
      JSON.stringify(
        await computeUsedIn({
          universeId,
          role: { id: 'everyone', key: 'everyone', permissions: BigInt(0) },
          viewer: { id: users.member, isSuperAdmin: false },
          fetcher: (async () => ({ ok: false, json: async () => ({}) })) as never,
        }),
      );
    as('member');
    expect((await worldMembers(request('/x'), params(closedWorldId))).status).toBe(200);
    expect(await usedIn()).toContain('closedworld');

    const ban = await prisma.ban.create({ data: { userId: users.member, worldId: closedWorldId } });
    expect((await worldMembers(request('/x'), params(closedWorldId))).status).toBe(404);
    expect(await usedIn()).not.toContain('closedworld');

    await prisma.ban.delete({ where: { id: ban.id } });
  });
});
