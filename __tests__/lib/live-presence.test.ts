/**
 * Live now: the game's live directory, narrowed to what one person may see.
 */
jest.mock('@/lib/db', () => ({
  prisma: {
    room: { findMany: jest.fn() },
    worldMember: { findMany: jest.fn() },
    user: { findMany: jest.fn() },
    friendship: { findMany: jest.fn() },
  },
}));

import { prisma } from '@/lib/db';
import type { SessionUser } from '@/lib/auth-session';
import { buildLiveView, fetchPresenceSnapshot, resetPresenceCache, type PresenceSnapshot } from '@/lib/live-presence';

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;

const PLAY = 'https://play.example.test';
const LOBBY = `${PLAY}/@/acme/office/lobby`;
const VAULT = `${PLAY}/@/acme/secret/vault`;
const BOTS_ONLY = `${PLAY}/@/acme/office/workshop`;

const ACME = { id: 'uni', name: 'Acme', slug: 'acme', isPublic: true, ownerId: 'owner' };
const ROOMS = [
  {
    id: 'r-lobby',
    name: 'Lobby',
    slug: 'lobby',
    isPublic: true,
    world: { id: 'w-office', name: 'Office', slug: 'office', isPublic: true, universe: ACME },
  },
  {
    id: 'r-vault',
    name: 'Vault',
    slug: 'vault',
    isPublic: true,
    world: { id: 'w-secret', name: 'Secret', slug: 'secret', isPublic: false, universe: ACME },
  },
  {
    id: 'r-workshop',
    name: 'Workshop',
    slug: 'workshop',
    isPublic: true,
    world: { id: 'w-office', name: 'Office', slug: 'office', isPublic: true, universe: ACME },
  },
];

const viewer: SessionUser = { id: 'u-me', uuid: 'me', email: null, name: 'Me', tags: [], isSuperAdmin: false };

function snapshot(): PresenceSnapshot {
  return {
    generatedAt: 1,
    users: [
      { uuid: 'me', status: 'online', woka: [], sessions: [{ playUri: LOBBY, since: 10 }] },
      { uuid: 'sara', status: 'busy', woka: ['/woka/sara.png'], sessions: [{ playUri: LOBBY, since: 20 }] },
      { uuid: 'hidden', status: 'online', woka: [], sessions: [{ playUri: LOBBY, since: 30 }] },
      { uuid: 'omar', status: 'online', woka: [], sessions: [{ playUri: VAULT, since: 5 }] },
    ],
    rooms: { [LOBBY]: { guests: 2, bots: 1 }, [VAULT]: { guests: 1, bots: 0 }, [BOTS_ONLY]: { guests: 0, bots: 3 } },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.PLAY_URL = PLAY;
  db.room.findMany.mockResolvedValue(ROOMS);
  db.worldMember.findMany.mockResolvedValue([]);
  db.friendship.findMany.mockResolvedValue([]);
  db.user.findMany.mockImplementation(({ where }: { where: { uuid: { in: string[] } } }) =>
    Promise.resolve(
      [
        { id: 'u-me', uuid: 'me', name: 'Me', preferences: [] },
        { id: 'u-sara', uuid: 'sara', name: 'Sara', preferences: [] },
        { id: 'u-hidden', uuid: 'hidden', name: 'Hidden', preferences: [{ key: 'people.shareRoom', value: 'nobody' }] },
        { id: 'u-omar', uuid: 'omar', name: 'Omar', preferences: [] },
      ].filter((user) => where.uuid.in.includes(user.uuid)),
    ),
  );
});

describe('buildLiveView', () => {
  it('shows only rooms you could enter, and leaves a private world out entirely, counts too', async () => {
    const view = await buildLiveView(snapshot(), viewer);
    expect(view.places.map((place) => place.name)).toEqual(['Lobby']);
    expect(view.people.map((person) => person.name)).toEqual(['Me', 'Sara']);
  });

  it('carries each person\'s account id, so their row can open their profile card', async () => {
    const view = await buildLiveView(snapshot(), viewer);
    // You are listed too, first. (The room's count also has its guests, who aren't listed.)
    expect(view.people.map((person) => [person.userId, person.you])).toEqual([['u-me', true], ['u-sara', false]]);
  });

  it('keeps you before an alphabetically earlier friend without changing the room count or its arrival order', async () => {
    db.user.findMany.mockResolvedValueOnce([
      { id: 'u-me', uuid: 'me', name: 'Zara', preferences: [] },
      { id: 'u-sara', uuid: 'sara', name: 'Amal', preferences: [] },
    ]);
    db.friendship.findMany.mockResolvedValueOnce([{ user1Id: 'u-me', user2Id: 'u-sara' }]);
    const view = await buildLiveView(snapshot(), viewer);
    expect(view.people.map((p) => [p.name, p.you, p.friend])).toEqual([['Zara', true, false], ['Amal', false, true]]);
    expect(view.places[0].people.map((p) => p.name)).toEqual(['Amal', 'Zara']);
    expect(view.places[0].count).toBe(4);
  });

  it('does not add a viewer outside the rooms in this view', async () => {
    const elsewhere = snapshot();
    elsewhere.users[0].sessions = [{ playUri: VAULT, since: 10 }];
    const view = await buildLiveView(elsewhere, viewer);
    expect(view.people.map((p) => p.uuid)).toEqual(['sara']);
    expect(view.places.some((room) => room.here)).toBe(false);
  });

  it('lists you in the room marked Here when you are in two, whichever you went to last', async () => {
    const twice = snapshot();
    twice.users[0].sessions.push({ playUri: BOTS_ONLY, since: 50 });
    const view = await buildLiveView(twice, viewer);
    // Both rooms have you; the view takes the first, the fuller one.
    expect(view.places.map((place) => [place.name, place.here])).toEqual([['Lobby', true], ['Workshop', true]]);
    expect(view.people.filter((person) => person.you).map((person) => person.place.name)).toEqual(['Lobby']);
  });

  it('counts people and guests, the bots apart, but not someone who hides where they are', async () => {
    const [lobby] = (await buildLiveView(snapshot(), viewer)).places;
    // Me, Sara and 2 guests, then a bot apart; the hidden person is in neither the faces nor the count.
    expect(lobby).toMatchObject({ count: 4, guests: 2, bots: 1, here: true, playPath: '/@/acme/office/lobby' });
    expect(lobby.people.map((person) => person.uuid)).toEqual(['sara', 'me']);
  });

  it('keeps a room with only bots apart from Live now, for the place pages', async () => {
    const view = await buildLiveView(snapshot(), viewer);
    expect(view.places.map((place) => place.name)).not.toContain('Workshop');
    expect(view.botRooms).toHaveLength(1);
    expect(view.botRooms[0]).toMatchObject({ name: 'Workshop', count: 0, guests: 0, bots: 3, here: false });
  });

  it('still honours the older "hide where I am" switch', async () => {
    db.user.findMany.mockResolvedValue([
      { id: 'u-me', uuid: 'me', name: 'Me', preferences: [] },
      { id: 'u-sara', uuid: 'sara', name: 'Sara', preferences: [{ key: 'people.hideLocation', value: true }] },
      { id: 'u-hidden', uuid: 'hidden', name: 'Hidden', preferences: [] },
    ]);
    const view = await buildLiveView(snapshot(), viewer);
    expect(view.people.map((person) => person.name)).toEqual(['Me', 'Hidden']);
  });

  it('shows someone who shares with friends only to their friends', async () => {
    db.user.findMany.mockResolvedValue([
      { id: 'u-me', uuid: 'me', name: 'Me', preferences: [] },
      { id: 'u-sara', uuid: 'sara', name: 'Sara', preferences: [{ key: 'people.shareRoom', value: 'friends' }] },
      { id: 'u-hidden', uuid: 'hidden', name: 'Hidden', preferences: [{ key: 'people.shareRoom', value: 'friends' }] },
    ]);
    db.friendship.findMany.mockResolvedValue([{ user1Id: 'u-me', user2Id: 'u-sara' }]);
    const view = await buildLiveView(snapshot(), viewer);
    expect(view.people.map((person) => person.name)).toEqual(['Me', 'Sara']);
    const [lobby] = view.places;
    // Me, Sara and 2 guests; the friends-only stranger is in neither the faces nor the count.
    expect(lobby.count).toBe(4);
  });

  it('marks the people who are your friends, whoever they share with', async () => {
    db.friendship.findMany.mockResolvedValue([{ user1Id: 'u-sara', user2Id: 'u-me' }]);
    const view = await buildLiveView(snapshot(), viewer);
    expect(view.people.map((person) => [person.name, person.friend])).toEqual([['Me', false], ['Sara', true]]);
    const [lobby] = view.places;
    expect(lobby.people.map((person) => [person.uuid, person.friend])).toEqual([
      ['sara', true],
      ['me', false],
    ]);
    // Asked about everyone else in view, not only those who share with friends.
    const where = db.friendship.findMany.mock.calls[0][0].where;
    expect(where.OR[0].user2Id.in).toEqual(expect.arrayContaining(['u-sara']));
    expect(where.OR[0].user2Id.in).not.toContain('u-me');
  });

  it('always shows you to yourself, even when you share with no one', async () => {
    db.user.findMany.mockResolvedValue([{ id: 'u-me', uuid: 'me', name: 'Me', preferences: [{ key: 'people.shareRoom', value: 'nobody' }] }]);
    const [lobby] = (await buildLiveView(snapshot(), viewer)).places;
    expect(lobby.here).toBe(true);
    expect(lobby.people.map((person) => person.uuid)).toEqual(['me']);
  });

  it('shows a private world to its members', async () => {
    db.worldMember.findMany.mockResolvedValue([{ worldId: 'w-secret' }]);
    const view = await buildLiveView(snapshot(), viewer);
    expect(view.places.map((place) => place.name).sort()).toEqual(['Lobby', 'Vault']);
    expect(view.people.find((person) => person.name === 'Omar')?.place.name).toBe('Vault');
  });

  it('keeps a room whose slug holds a "/", and encodes it in the path to the room', async () => {
    const room = { ...ROOMS[0], id: 'r-team', name: 'Team A', slug: 'team/a' };
    db.room.findMany.mockResolvedValue([room]);
    const uri = `${PLAY}/@/acme/office/team%2Fa`;
    const view = await buildLiveView(
      { generatedAt: 1, users: [{ uuid: 'sara', status: 'online', woka: [], sessions: [{ playUri: uri, since: 1 }] }], rooms: {} },
      viewer,
    );
    expect(db.room.findMany.mock.calls[0][0].where.OR).toEqual([
      { slug: 'team/a', world: { slug: 'office', universe: { slug: 'acme' } } },
    ]);
    expect(view.places).toMatchObject([{ name: 'Team A', playPath: '/@/acme/office/team%2Fa' }]);
    expect(view.people.map((person) => person.name)).toEqual(['Sara']);
  });

  it('keeps a room whose slug holds a "%"', async () => {
    const room = { ...ROOMS[0], id: 'r-sale', name: 'Sale', slug: '50%-off' };
    db.room.findMany.mockResolvedValue([room]);
    const uri = `${PLAY}/@/acme/office/50%25-off`;
    const view = await buildLiveView(
      { generatedAt: 1, users: [{ uuid: 'sara', status: 'online', woka: [], sessions: [{ playUri: uri, since: 1 }] }], rooms: {} },
      viewer,
    );
    expect(db.room.findMany.mock.calls[0][0].where.OR).toEqual([
      { slug: '50%-off', world: { slug: 'office', universe: { slug: 'acme' } } },
    ]);
    expect(view.places).toMatchObject([{ name: 'Sale', playPath: '/@/acme/office/50%25-off' }]);
  });

  it('makes Woka layers absolute against the game and keeps the status', async () => {
    const view = await buildLiveView(snapshot(), viewer);
    expect(view.people.find((person) => person.name === 'Sara')).toMatchObject({ status: 'busy', woka: [`${PLAY}/woka/sara.png`] });
  });
});

describe('fetchPresenceSnapshot', () => {
  const fetchMock = jest.fn();
  beforeEach(() => {
    resetPresenceCache();
    process.env.ADMIN_API_TOKEN = 'token';
    global.fetch = fetchMock as unknown as typeof fetch;
    fetchMock.mockReset();
  });

  it('asks the game with the admin token, and shares the answer for a few seconds', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => snapshot() });
    await fetchPresenceSnapshot();
    await fetchPresenceSnapshot();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe(`${PLAY}/presence`);
    expect(init.headers).toEqual({ Authorization: 'token' });
  });

  it('says nothing (null) when the game has no live directory yet', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) });
    expect(await fetchPresenceSnapshot()).toBeNull();
  });

  it('says nothing when the game is unreachable', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockRejectedValue(new Error('down'));
    expect(await fetchPresenceSnapshot()).toBeNull();
  });
});
