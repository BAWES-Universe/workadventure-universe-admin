/**
 * @jest-environment node
 */
/**
 * House rules against a real database: who may change a place's rules, that the strictest wins, and that they hold for
 * rings, friend requests, name search and where someone shows. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to
 * a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/house-rules-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { prisma } from '@/lib/db';
import { ensureBuiltInRoles } from '@/lib/roles';
import { joinUniverse } from '@/lib/universe-members';
import { lookUpPeople } from '@/lib/brick-people';
import { applyFriendAction, findAccount, placeNames, savePeopleSettings, searchPeople } from '@/lib/friends';
import { recordMet } from '@/lib/friends-discover';
import { houseRulesHere, ringReach } from '@/lib/house-rules-here';
import { savedHouseRules, type PlaceLevel } from '@/lib/house-rules';
import { buildLiveView, resetPresenceCache } from '@/lib/live-presence';
import { GET as getRoomRules, PATCH as patchRoom } from '@/app/api/admin/rooms/[id]/house-rules/route';
import { PATCH as patchWorld } from '@/app/api/admin/worlds/[id]/house-rules/route';
import { PATCH as patchUniverse } from '@/app/api/admin/universes/[id]/house-rules/route';
import { GET as ringsRoute } from '@/app/api/house-rules/rings/route';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/push-messages', () => ({ notifyFriendRequest: jest.fn(), notifyFriendAccepted: jest.fn() }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const ids: Record<string, string> = {};
const uuids: Record<string, string> = {};
let universeId = '';
let worldId = '';
let libraryId = '';

const link = (room: string) => `https://play.test/@/hr-${tag}/bawes/${room}`;

function signIn(who: string | null) {
  (getSessionUser as jest.Mock).mockResolvedValue(who ? { id: ids[who], uuid: uuids[who], isSuperAdmin: who === 'super' } : null);
}

type Handler = (request: NextRequest, context: { params: Promise<{ id: string }> }) => Promise<Response>;

async function call(handler: Handler, who: string | null, id: string, body?: unknown) {
  signIn(who);
  const request = new NextRequest('https://orbit.test/x', body === undefined ? undefined : { method: 'PATCH', body: JSON.stringify(body) });
  const response = await handler(request, { params: Promise.resolve({ id }) });
  return { status: response.status, body: await response.json() };
}

/** What the game says about who is where. */
function inRooms(where: Record<string, string>) {
  resetPresenceCache();
  global.fetch = jest.fn(async () =>
    new Response(
      JSON.stringify({
        generatedAt: 1,
        users: Object.entries(where).map(([who, room]) => ({ uuid: uuids[who], status: 'online', woka: [], sessions: [{ playUri: link(room), since: 1 }] })),
        rooms: {},
      }),
    ),
  ) as unknown as typeof fetch;
}

run('house rules against a real database', () => {
  const realFetch = global.fetch;

  beforeAll(async () => {
    process.env.PLAY_URL = 'https://play.test';
    process.env.ADMIN_API_TOKEN = 'token';
    for (const who of ['owner', 'worldadmin', 'member', 'outsider', 'friend', 'super']) {
      uuids[who] = `hr-${who}-${tag}`;
      ids[who] = (await prisma.user.create({ data: { uuid: uuids[who], email: `${uuids[who]}@example.test`, name: `hr${tag} ${who}` } })).id;
    }
    universeId = (await prisma.universe.create({ data: { slug: `hr-${tag}`, name: 'Nebula', ownerId: ids.owner } })).id;
    worldId = (await prisma.world.create({ data: { universeId, slug: 'bawes', name: 'Bawes' } })).id;
    await prisma.room.create({ data: { worldId, slug: 'lobby', name: 'Lobby' } });
    libraryId = (await prisma.room.create({ data: { worldId, slug: 'library', name: 'Library' } })).id;
    await ensureBuiltInRoles(prisma, universeId);
    const editor = await prisma.role.findUniqueOrThrow({ where: { universeId_key: { universeId, key: 'editor' } } });
    await joinUniverse(prisma, { universeId, userId: ids.worldadmin, worlds: { allWorlds: false, worldIds: [worldId] }, roles: [{ roleId: editor.id, scope: { allWorlds: false, worldIds: [worldId] } }] });
    await joinUniverse(prisma, { universeId, userId: ids.member, worlds: { allWorlds: false, worldIds: [worldId] }, roles: [] });
  });

  beforeEach(async () => {
    inRooms({});
    await prisma.universe.update({ where: { id: universeId }, data: { houseRules: { rings: null } } });
    await prisma.world.update({ where: { id: worldId }, data: { houseRules: { rings: null } } });
    await prisma.room.updateMany({ where: { worldId }, data: { houseRules: { rings: null } } });
    await prisma.friendship.deleteMany({ where: { OR: [{ user1Id: { in: Object.values(ids) } }, { user2Id: { in: Object.values(ids) } }] } });
    await prisma.playerBlock.deleteMany({ where: { blockerId: { in: Object.values(ids) } } });
    await prisma.playerBlockLift.deleteMany({ where: { blockerId: { in: Object.values(ids) } } });
    await prisma.heldFriendRequest.deleteMany({ where: { fromId: { in: Object.values(ids) } } });
  });

  afterAll(async () => {
    global.fetch = realFetch;
    await prisma.universe.deleteMany({ where: { id: universeId } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(ids) } } });
    await prisma.$disconnect();
  });

  it('lets only the right admins change a place', async () => {
    const change = { rings: 'off' };
    expect((await call(patchRoom, null, libraryId, change)).status).toBe(401);
    for (const who of ['member', 'outsider']) {
      expect((await call(patchRoom, who, libraryId, change)).status).toBe(403);
      expect((await call(patchWorld, who, worldId, change)).status).toBe(403);
      expect((await call(patchUniverse, who, universeId, change)).status).toBe(403);
    }
    // Editor of this world: its rooms and the world, not the universe
    expect((await call(patchRoom, 'worldadmin', libraryId, change)).status).toBe(200);
    expect((await call(patchWorld, 'worldadmin', worldId, change)).status).toBe(200);
    expect((await call(patchUniverse, 'worldadmin', universeId, change)).status).toBe(403);
    expect((await call(patchUniverse, 'owner', universeId, change)).status).toBe(200);
    expect((await call(patchUniverse, 'super', universeId, change)).status).toBe(200);
  });

  it('hides a private room from someone who cannot see it', async () => {
    await prisma.room.update({ where: { id: libraryId }, data: { isPublic: false } });
    try {
      expect((await call(getRoomRules, 'outsider', libraryId)).status).toBe(404);
    } finally {
      await prisma.room.update({ where: { id: libraryId }, data: { isPublic: true } });
    }
  });

  it('refuses a rule it does not know', async () => {
    expect((await call(patchRoom, 'owner', libraryId, { rings: 'loud' })).status).toBe(400);
    expect((await call(patchRoom, 'owner', libraryId, { shout: true })).status).toBe(400);
    expect((await call(patchRoom, 'owner', libraryId, { findByName: 'on' })).status).toBe(400);
  });

  it('keeps the strictest of every level, and changes only what is sent', async () => {
    await call(patchWorld, 'owner', worldId, { rings: 'off' });
    const room = await call(patchRoom, 'owner', libraryId, { rings: 'members', friendRequests: 'members' });
    expect(room.body.rules).toEqual({ rings: 'members', friendRequests: 'members' });
    expect(room.body.effective).toEqual({ rings: 'off', friendRequests: 'members' });
    const cleared = await call(patchRoom, 'owner', libraryId, { rings: null, hideRoomName: true });
    expect(cleared.body.rules).toEqual({ friendRequests: 'members', hideRoomName: true });
  });

  it('keeps every change when several are saved at the same moment', async () => {
    const places: [PlaceLevel, string][] = [['universe', universeId], ['world', worldId], ['room', libraryId]];
    for (const [level, id] of places) {
      await Promise.all([
        savedHouseRules(level, id, { rings: 'off' }),
        savedHouseRules(level, id, { friendRequests: 'members' }),
        savedHouseRules(level, id, { findByName: 'off' }),
        savedHouseRules(level, id, { hideRoomName: true }),
      ]);
      // Changes nothing, so it answers what is stored.
      expect(await savedHouseRules(level, id, {})).toEqual({ rings: 'off', friendRequests: 'members', findByName: 'off', hideRoomName: true });
    }
  });

  it('turns rings off in a quiet room, or keeps them to members', async () => {
    await call(patchRoom, 'owner', libraryId, { rings: 'off' });
    expect(await ringReach(uuids.member, [link('library')])).toBe('off');
    expect(await ringReach(uuids.owner, [link('library')])).toBe('off');
    expect(await ringReach(uuids.member, [link('lobby')])).toBe('ok');
    // One tab in the quiet room is enough
    expect(await ringReach(uuids.member, [link('lobby'), link('library')])).toBe('off');

    await call(patchRoom, 'owner', libraryId, { rings: 'members' });
    expect(await ringReach(uuids.member, [link('library')])).toBe('ok');
    expect(await ringReach(uuids.owner, [link('library')])).toBe('ok');
    expect(await ringReach(uuids.outsider, [link('library')])).toBe('members');
    expect(await ringReach(`guest-${tag}`, [link('library')])).toBe('members');
    expect(await ringReach(null, [link('library')])).toBe('members');
  });

  it('answers the game only with the admin token', async () => {
    const url = `https://orbit.test/api/house-rules/rings?actorUuid=${uuids.member}&playUri=${encodeURIComponent(link('library'))}`;
    expect((await ringsRoute(new NextRequest(url))).status).toBe(401);
    const ok = await ringsRoute(new NextRequest(url, { headers: { Authorization: 'token' } }));
    expect(await ok.json()).toEqual({ rings: 'ok' });
  });

  it('builds the card for the room you are in', async () => {
    expect(await houseRulesHere(uuids.member, link('library'))).toBeNull();
    await call(patchRoom, 'owner', libraryId, { rings: 'off', friendRequests: 'members' });
    expect(await houseRulesHere(uuids.member, link('library'))).toEqual({
      roomName: 'Library',
      worldName: 'Bawes',
      universeName: 'Nebula',
      setBy: 'world',
      ringsBy: 'room',
      friendRequestsBy: 'room',
      findByNameBy: null,
      hideRoomNameBy: null,
      rings: 'off',
      ringsMembersOf: '',
      friendRequests: 'members',
      friendRequestsMembersOf: 'Bawes',
      findByNameOff: false,
      hideRoomName: false,
      elsewhere: 'friends_and_members',
    });
    await call(patchRoom, 'owner', libraryId, { rings: null, friendRequests: null });
    await call(patchUniverse, 'owner', universeId, { rings: 'off' });
    const card = await houseRulesHere(uuids.member, link('library'));
    expect(card?.setBy).toBe('universe');
    // The whole universe is quiet: nothing to say about elsewhere
    expect(card?.elsewhere).toBeNull();
  });

  it('says which level each rule on the card comes from', async () => {
    await call(patchUniverse, 'owner', universeId, { friendRequests: 'members', findByName: 'off' });
    await call(patchWorld, 'owner', worldId, { rings: 'members', hideRoomName: true });
    await call(patchRoom, 'owner', libraryId, { rings: 'off', findByName: 'off' });
    expect(await houseRulesHere(uuids.member, link('library'))).toMatchObject({
      ringsBy: 'room',
      friendRequestsBy: 'universe',
      // The wider level is the one the room cannot loosen
      findByNameBy: 'universe',
      hideRoomNameBy: 'world',
      friendRequestsMembersOf: 'Nebula',
      // What an older game reads is as before
      setBy: 'world',
    });
    // A world's members are fewer than its universe's, so theirs is the rule that holds
    await call(patchRoom, 'owner', libraryId, { rings: null, friendRequests: 'members' });
    expect(await houseRulesHere(uuids.member, link('library'))).toMatchObject({
      ringsBy: 'world',
      friendRequestsBy: 'room',
      friendRequestsMembersOf: 'Bawes',
    });
  });

  it('holds friend requests to the rules where the person is now', async () => {
    await call(patchRoom, 'owner', libraryId, { friendRequests: 'members' });
    const outsider = (await findAccount(uuids.outsider))!;
    const member = (await findAccount(uuids.member))!;
    const friend = (await findAccount(uuids.friend))!;
    inRooms({ friend: 'library' });
    await expect(applyFriendAction(outsider, friend, 'request')).rejects.toMatchObject({ code: 'not_accepting_requests' });
    await expect(applyFriendAction(member, friend, 'request')).resolves.toBe('request_sent');
    inRooms({ friend: 'lobby' });
    await expect(applyFriendAction(outsider, friend, 'request')).resolves.toBe('request_sent');
  });

  it('holds a held request to the rules too, and tells a blocked sender nothing else', async () => {
    const outsider = (await findAccount(uuids.outsider))!;
    const friend = (await findAccount(uuids.friend))!;
    await applyFriendAction(friend, outsider, 'block_requests');
    await call(patchRoom, 'owner', libraryId, { friendRequests: 'members' });
    inRooms({ friend: 'library' });
    // Blocked or not, the same answer
    await expect(applyFriendAction(outsider, friend, 'request')).rejects.toMatchObject({ code: 'not_accepting_requests' });
    inRooms({});
    await expect(applyFriendAction(outsider, friend, 'request')).resolves.toBe('request_sent');
    await applyFriendAction(friend, outsider, 'unblock_requests', null, { seen: new Date(Date.now() + 1000) });
    // Lifted while they are in the quiet place: it stays held
    inRooms({ friend: 'library' });
    await expect(applyFriendAction(outsider, friend, 'request')).resolves.toBe('request_sent');
    expect(await prisma.friendship.count({ where: { OR: [{ user1Id: outsider.id }, { user2Id: outsider.id }] } })).toBe(0);
    inRooms({});
    await expect(applyFriendAction(outsider, friend, 'request')).resolves.toBe('request_sent');
    expect(await prisma.friendship.count({ where: { requestedById: outsider.id, status: 'pending' } })).toBe(1);
  });

  it('tells a Brick not to offer asking where the rules would refuse, and to offer it for someone met', async () => {
    const me = (await findAccount(uuids.outsider))!;
    const friend = (await findAccount(uuids.friend))!;
    const canAsk = async () => (await lookUpPeople(me, `hr${tag} friend`)).people.map((person) => person.canAsk);
    await call(patchRoom, 'owner', libraryId, { friendRequests: 'members' });
    inRooms({ friend: 'library' });
    expect(await canAsk()).toEqual([false]);
    inRooms({ friend: 'lobby' });
    expect(await canAsk()).toEqual([true]);
    await savePeopleSettings(friend.id, { friendRequestsFrom: 'shared_world' });
    try {
      expect(await canAsk()).toEqual([false]);
      await recordMet(uuids.outsider, [uuids.friend], link('lobby'));
      expect(await canAsk()).toEqual([true]);
    } finally {
      await savePeopleSettings(friend.id, { friendRequestsFrom: 'anyone' });
      await prisma.personMet.deleteMany({ where: { OR: [{ user1Id: me.id }, { user2Id: me.id }] } });
    }
  });

  it('keeps people inside a place that turns it off out of the name search', async () => {
    const me = (await findAccount(uuids.outsider))!;
    const found = async () => (await searchPeople(me, `hr${tag} friend`)).map((person) => person.uuid);
    await call(patchRoom, 'owner', libraryId, { findByName: 'off' });
    inRooms({ friend: 'library' });
    expect(await found()).toEqual([]);
    inRooms({ friend: 'lobby' });
    expect(await found()).toEqual([uuids.friend]);
  });

  it('says where a room is quiet or hides its name, and keeps its people off Live now', async () => {
    await call(patchRoom, 'owner', libraryId, { rings: 'off', hideRoomName: true });
    expect(await placeNames([link('library'), link('lobby')])).toEqual({
      [link('library')]: { universe: 'Nebula', world: 'Bawes', room: 'Library', quiet: true, hideRoomName: true },
      [link('lobby')]: { universe: 'Nebula', world: 'Bawes', room: 'Lobby' },
    });
    const snapshot = {
      generatedAt: 1,
      users: [{ uuid: uuids.friend, status: 'online' as const, woka: [], sessions: [{ playUri: link('library'), since: 1 }] }],
      rooms: {},
    };
    const view = await buildLiveView(snapshot, { id: ids.outsider, uuid: uuids.outsider, isSuperAdmin: false } as never);
    expect(view.places).toEqual([]);
    expect(view.people).toEqual([]);
  });
});
