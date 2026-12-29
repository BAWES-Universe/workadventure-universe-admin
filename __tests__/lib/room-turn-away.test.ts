/**
 * @jest-environment node
 */

jest.mock('@/lib/db', () => ({
  prisma: {
    room: { findMany: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn() },
    universe: { findUnique: jest.fn() },
    roomAccess: { groupBy: jest.fn() },
    user: { findMany: jest.fn() },
    ban: { findMany: jest.fn(async () => []) }, worldMember: { findMany: jest.fn() },
    role: { findMany: jest.fn() },
    brickHome: { findMany: jest.fn() },
    brickVisit: { findMany: jest.fn() },
  },
}));

jest.mock('@/lib/brick-visit', () => ({ brickIsHereFor: jest.fn() }));

import { brickIsHereFor } from '@/lib/brick-visit';
import { prisma } from '@/lib/db';
import { closedRoomScreen, LOOK_AGAIN_MS, peopleInside, tellGameRoomsInside, tellGameRoomRule, turnAwayThoseInside } from '@/lib/room-turn-away';

const db = prisma as unknown as Record<'room' | 'user' | 'worldMember' | 'role' | 'brickHome' | 'brickVisit', { findMany: jest.Mock }> & {
  room: { findFirst: jest.Mock; findUnique: jest.Mock };
  roomAccess: { groupBy: jest.Mock };
};

const room = {
  id: 'finance',
  slug: 'finance',
  name: 'Finance',
  isPublic: false,
  enterRoleIds: ['r-accountant'],
  world: { id: 'w', name: 'HQ', slug: 'hq', isPublic: false, universeId: 'u', universe: { slug: 'acme', isPublic: false, ownerId: 'owner' } },
};

const realFetch = global.fetch;
const fetchMock = jest.fn();
const env = { ...process.env };

afterEach(() => {
  jest.clearAllTimers();
});

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  db.roomAccess.groupBy.mockResolvedValue([]);
  db.room.findFirst.mockResolvedValue(null);
  db.brickHome.findMany.mockResolvedValue([]);
  db.brickVisit.findMany.mockResolvedValue([]);
  process.env.PLAY_URL = 'https://play.test';
  process.env.ADMIN_API_TOKEN = 'token';
  global.fetch = fetchMock as unknown as typeof fetch;
  db.room.findMany.mockResolvedValue([room]);
  db.role.findMany.mockImplementation(async ({ where }: { where: { showBadge?: boolean } }) =>
    where.showBadge
      ? [{ name: 'Accountant' }]
      : [{ id: 'r-accountant', universeId: 'u', key: 'accountant', permissions: BigInt(0) }],
  );
});

afterAll(() => {
  global.fetch = realFetch;
  process.env = env;
});

describe('the screen', () => {
  it('says which room and which role', async () => {
    expect(await closedRoomScreen(room, true, true)).toEqual({
      code: 'MEMBERS_ONLY',
      title: 'You can’t stay in Finance',
      subtitle: 'It’s open only to Accountant',
      details: 'To come back, ask an admin of HQ for this role.',
    });
    expect(await closedRoomScreen(room, false, true)).toMatchObject({
      title: 'You can’t enter Finance',
      details: 'Ask an admin of HQ for this role.',
    });
  });

  it('names no role to somebody who is not a member of the world', async () => {
    const screen = await closedRoomScreen(room, false, false);
    expect(screen.subtitle).toBe('It’s open only to some roles');
    expect(db.role.findMany).not.toHaveBeenCalled();
  });

  it('names no role whose badge is off', async () => {
    db.role.findMany.mockResolvedValue([]);
    const screen = await closedRoomScreen(room, false, true);
    expect(screen.subtitle).toBe('It’s open only to some roles');
    expect(db.role.findMany.mock.calls[0][0]).toMatchObject({ where: { showBadge: true } });
  });
});

/** A game with these people at each address. */
const gameWith = (at: (roomUrl: string) => string[]) =>
  fetchMock.mockImplementation(async (url: URL, init: RequestInit) =>
    url.pathname === '/room/people'
      ? new Response(JSON.stringify({ people: Object.fromEntries((JSON.parse(init.body as string).roomUrls as string[]).map((room) => [room, at(room)])) }))
      : new Response('ok'),
  );
const asked = () =>
  fetchMock.mock.calls
    .filter(([url]) => (url as URL).pathname === '/room/people')
    .map(([, init]) => JSON.parse((init as RequestInit).body as string).roomUrls);

/** What the game was asked to do. */
const sent = () =>
  fetchMock.mock.calls
    .filter(([url]) => (url as URL).pathname === '/room/turn-away')
    .map(([, init]) => JSON.parse((init as RequestInit).body as string));

describe('turning away the people inside', () => {
  const users = [
    { id: 'ali', uuid: 'u-ali', email: 'ali@x.test', name: 'Ali', isGuest: false },
    { id: 'omar', uuid: 'u-omar', email: 'omar@x.test', name: 'Omar', isGuest: false },
    { id: 'owner', uuid: 'u-owner', email: 'o@x.test', name: 'Owner', isGuest: false },
  ];
  const memberships = [
    { userId: 'ali', worldId: 'w', tags: ['accountant', 'member'], world: { universeId: 'u' } },
    { userId: 'omar', worldId: 'w', tags: ['member'], world: { universeId: 'u' } },
  ];

  beforeEach(() => {
    // The accounts listed with a room's rule (its owner, super admins) are asked for by id: none here unless a test says
    db.user.findMany.mockImplementation(async ({ where }: { where: { OR?: { id?: string }[] } }) =>
      where.OR?.some((clause) => clause.id !== undefined) ? [] : users);
    db.worldMember.findMany.mockImplementation(async ({ where }: { where: { userId: string | { in: string[] } } }) =>
      memberships.filter((row) => (typeof where.userId === 'string' ? row.userId === where.userId : where.userId.in.includes(row.userId))),
    );
  });

  it('sends out those who may no longer enter, guests included, and nobody else', async () => {
    gameWith(() => ['u-ali', 'u-omar', 'u-owner', 'guest-1']);
    await turnAwayThoseInside({ id: 'finance' });
    expect(sent()).toEqual([
      { roomUrl: 'https://play.test/@/acme/hq/finance', userUuids: ['u-omar'], screen: expect.objectContaining({ subtitle: 'It’s open only to Accountant' }) },
      { roomUrl: 'https://play.test/@/acme/hq/finance', userUuids: ['guest-1'], screen: expect.objectContaining({ subtitle: 'It’s open only to some roles' }) },
    ]);
  });

  it('sends out the Bricks the door would no longer let in, although their person is elsewhere', async () => {
    db.brickHome.findMany.mockResolvedValue([
      { roomId: 'finance', botId: 'omars' },
      { roomId: 'finance', botId: 'alis' },
    ]);
    db.brickVisit.findMany.mockResolvedValue([{ roomId: 'finance', botId: 'walking' }]);
    jest.mocked(brickIsHereFor).mockImplementation(async (botId) => botId === 'alis');
    gameWith(() => []);
    await turnAwayThoseInside({ id: 'finance' });
    expect(sent()).toMatchObject([{ roomUrl: 'https://play.test/@/acme/hq/finance', userUuids: ['bot-omars', 'bot-walking'] }]);
    expect(brickIsHereFor).toHaveBeenCalledWith('alis', 'https://play.test/@/acme/hq/finance');
  });

  it('keeps a Brick it could not ask about, and still deals with the others and the rule', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    db.brickHome.findMany.mockResolvedValue([
      { roomId: 'finance', botId: 'broken' },
      { roomId: 'finance', botId: 'omars' },
    ]);
    jest.mocked(brickIsHereFor).mockImplementation(async (botId) => {
      if (botId === 'broken') throw new Error('database');
      return false;
    });
    gameWith(() => []);
    await turnAwayThoseInside({ id: 'finance' });
    expect(sent()).toMatchObject([{ userUuids: ['bot-omars'] }]);
    expect(fetchMock.mock.calls.filter(([url]) => (url as URL).pathname === '/room/rule')).toHaveLength(1);
  });

  it('still sends the others and tells the rule when the game could not send one group out', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    gameWith(() => ['u-omar', 'guest-1']);
    const game = fetchMock.getMockImplementation()!;
    let failOnce = true;
    fetchMock.mockImplementation(async (url: URL, init: RequestInit) => {
      if (url.pathname === '/room/turn-away' && failOnce) {
        failOnce = false;
        return new Response('Could not tell every back server', { status: 503 });
      }
      return game(url, init);
    });
    await turnAwayThoseInside({ id: 'finance' });
    expect(sent().map((call) => call.userUuids)).toEqual([['u-omar'], ['guest-1']]);
    expect(fetchMock.mock.calls.filter(([url]) => (url as URL).pathname === '/room/rule')).toHaveLength(1);
    expect(console.error).toHaveBeenCalledWith('Could not turn people away from a room:', expect.any(Error));
  });

  it('still sends the later batches when the game fails one', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    gameWith(() => Array.from({ length: 501 }, (_, index) => `guest-${index}`));
    const game = fetchMock.getMockImplementation()!;
    let failOnce = true;
    fetchMock.mockImplementation(async (url: URL, init: RequestInit) => {
      if (url.pathname === '/room/turn-away' && failOnce) {
        failOnce = false;
        return new Response('Could not tell every back server', { status: 503 });
      }
      return game(url, init);
    });
    await turnAwayThoseInside({ id: 'finance' });
    expect(sent().map((call) => call.userUuids.length)).toEqual([500, 1]);
  });

  it('tells the game which roles the room is now open to', async () => {
    gameWith(() => ['u-ali']);
    await turnAwayThoseInside({ id: 'finance' });
    const rules = fetchMock.mock.calls
      .filter(([url]) => (url as URL).pathname === '/room/rule')
      .map(([, init]) => JSON.parse((init as RequestInit).body as string));
    expect(rules).toEqual([{ roomUrl: 'https://play.test/@/acme/hq/finance', openTo: 'admin,accountant', roomPrivate: true }]);
  });

  it('still tells the later rooms of a newly public place when the game fails one', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    db.room.findMany.mockResolvedValue(Array.from({ length: 12 }, (_, index) => ({ ...room, id: `r${index}`, slug: `r${index}` })));
    gameWith(() => ['u-ali']);
    const game = fetchMock.getMockImplementation()!;
    let failOnce = true;
    fetchMock.mockImplementation(async (url: URL, init: RequestInit) => {
      if (url.pathname === '/room/rule' && failOnce) {
        failOnce = false;
        return new Response('Could not tell every back server', { status: 503 });
      }
      return game(url, init);
    });
    await tellGameRoomsInside({ worldId: 'w' });
    expect(fetchMock.mock.calls.filter(([url]) => (url as URL).pathname === '/room/rule')).toHaveLength(12);
  });

  it('tells every room of a newly public place when who is inside cannot be read', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    db.room.findMany.mockResolvedValue([room, { ...room, id: 'lobby', slug: 'lobby' }]);
    gameWith(() => ['u-ali']);
    const game = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: URL, init: RequestInit) =>
      url.pathname === '/room/people' ? new Response('Back is away', { status: 503 }) : game(url, init));
    await tellGameRoomsInside({ worldId: 'w' });
    expect(fetchMock.mock.calls.filter(([url]) => (url as URL).pathname === '/room/rule')).toHaveLength(2);
  });

  it('tells the game again about every occupied room of a place that turned public, and no empty one', async () => {
    const around = { ...room.world, isPublic: true, universe: { ...room.world.universe, isPublic: true } };
    db.room.findMany.mockResolvedValue([
      { ...room, enterRoleIds: [], world: around },
      { ...room, id: 'lobby', slug: 'lobby', isPublic: true, enterRoleIds: [], world: around },
      { ...room, id: 'empty', slug: 'empty', enterRoleIds: [], world: around },
    ]);
    gameWith((url) => (url.endsWith('/empty') ? [] : ['u-ali']));
    await tellGameRoomsInside({ worldId: 'w' });
    expect(db.room.findMany.mock.calls[0][0]).toMatchObject({ where: { worldId: 'w' } });
    const rules = fetchMock.mock.calls
      .filter(([url]) => (url as URL).pathname === '/room/rule')
      .map(([, init]) => JSON.parse((init as RequestInit).body as string));
    expect(rules).toEqual([
      { roomUrl: 'https://play.test/@/acme/hq/finance', openTo: '*', roomPrivate: true },
      { roomUrl: 'https://play.test/@/acme/hq/lobby', openTo: '', roomPrivate: false },
    ]);
  });

  it('tells the game a room opened to everyone again is kept to no roles', async () => {
    db.room.findUnique.mockResolvedValue({ ...room, isPublic: true, enterRoleIds: [] });
    gameWith(() => []);
    await tellGameRoomRule('finance');
    const rules = fetchMock.mock.calls
      .filter(([url]) => (url as URL).pathname === '/room/rule')
      .map(([, init]) => JSON.parse((init as RequestInit).body as string));
    expect(rules).toEqual([{ roomUrl: 'https://play.test/@/acme/hq/finance', openTo: '', roomPrivate: true }]);
    expect(sent()).toEqual([]);
    // And once more shortly after, should the first call have been missed
    fetchMock.mockClear();
    await jest.advanceTimersByTimeAsync(LOOK_AGAIN_MS);
    expect(fetchMock.mock.calls.filter(([url]) => (url as URL).pathname === '/room/rule')).toHaveLength(1);
  });

  it('lists the accounts the door lets in without a role beside the roles', async () => {
    (prisma.universe.findUnique as jest.Mock).mockResolvedValue({ ownerId: 'owner' });
    db.user.findMany.mockImplementation(async ({ where }: { where: { OR?: { id?: string; email?: unknown }[] } }) =>
      where.OR?.some((clause) => clause.id === 'owner') ? [{ uuid: 'u-owner' }] : users);
    gameWith(() => ['u-ali']);
    await turnAwayThoseInside({ id: 'finance' });
    const rule = fetchMock.mock.calls.find(([url]) => (url as URL).pathname === '/room/rule')!;
    expect(JSON.parse((rule[1] as RequestInit).body as string).openTo).toBe('admin,accountant,u-owner');
  });

  it('looks again shortly after, for somebody who arrived just after the first look', async () => {
    let inside = ['u-ali'];
    gameWith(() => inside);
    await turnAwayThoseInside({ id: 'finance' });
    expect(sent()).toEqual([]);
    inside = ['u-ali', 'u-omar'];
    await jest.advanceTimersByTimeAsync(LOOK_AGAIN_MS);
    expect(sent()).toMatchObject([{ userUuids: ['u-omar'] }]);
  });

  it('also asks at the address the room was opened at before a rename, unless another room has it now', async () => {
    db.roomAccess.groupBy.mockResolvedValue([
      { roomId: 'finance', playUri: 'https://play.test/@/acme/hq/money', _max: { accessedAt: new Date(2) } },
      { roomId: 'finance', playUri: 'https://play.test/@/acme/hq/taken', _max: { accessedAt: new Date(1) } },
    ]);
    db.room.findMany.mockImplementation(async ({ where }: { where: { OR?: unknown } }) =>
      where.OR ? [{ id: 'other', slug: 'taken', world: { slug: 'hq', universe: { slug: 'acme' } } }] : [room]);
    gameWith((url) => (url.endsWith('/money') ? ['u-omar'] : []));
    await turnAwayThoseInside({ id: 'finance' });
    expect(asked()).toEqual([['https://play.test/@/acme/hq/finance', 'https://play.test/@/acme/hq/money']]);
    expect(sent()).toMatchObject([{ roomUrl: 'https://play.test/@/acme/hq/money', userUuids: ['u-omar'] }]);
  });

  it('asks the game once however many rooms a change can close', async () => {
    db.room.findMany.mockResolvedValue([room, { ...room, id: 'board', slug: 'board' }, { ...room, id: 'hr', slug: 'hr' }]);
    gameWith(() => []);
    await turnAwayThoseInside({ world: { universeId: 'u' } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(asked()[0]).toHaveLength(3);
  });

  it('says it does not know who is inside when the game cannot say, rather than nobody', async () => {
    fetchMock.mockResolvedValue(new Response('busy', { status: 503 }));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(await peopleInside(room)).toBeNull();
  });

  it('looks only at rooms that are not open to just anyone', async () => {
    gameWith(() => []);
    await turnAwayThoseInside({ id: 'finance' });
    expect(db.room.findMany.mock.calls[0][0]).toMatchObject({
      where: { AND: [{ id: 'finance' }, { OR: [{ isPublic: false }, { world: { isPublic: false } }, { world: { universe: { isPublic: false } } }] }] },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never fails the change when the game cannot be reached', async () => {
    fetchMock.mockRejectedValue(new Error('down'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(turnAwayThoseInside({ id: 'finance' })).resolves.toBeUndefined();
  });
});
