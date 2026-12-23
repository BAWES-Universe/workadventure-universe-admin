/**
 * @jest-environment node
 */

jest.mock('@/lib/db', () => ({
  prisma: {
    room: { findMany: jest.fn() },
    user: { findMany: jest.fn() },
    worldMember: { findMany: jest.fn() },
    role: { findMany: jest.fn() },
  },
}));

import { prisma } from '@/lib/db';
import { closedRoomScreen, turnAwayThoseInside } from '@/lib/room-turn-away';

const db = prisma as unknown as Record<'room' | 'user' | 'worldMember' | 'role', { findMany: jest.Mock }>;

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

beforeEach(() => {
  jest.clearAllMocks();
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
    expect(await closedRoomScreen(room, true)).toEqual({
      code: 'MEMBERS_ONLY',
      title: 'You can’t stay in Finance',
      subtitle: 'It’s open only to Accountant',
      details: 'To come back, ask an admin of HQ for this role.',
    });
    expect(await closedRoomScreen(room, false)).toMatchObject({
      title: 'You can’t enter Finance',
      details: 'Ask an admin of HQ for this role.',
    });
  });

  it('names no role whose badge is off', async () => {
    db.role.findMany.mockResolvedValue([]);
    const screen = await closedRoomScreen(room, false);
    expect(screen.subtitle).toBe('It’s open only to some roles');
    expect(db.role.findMany.mock.calls[0][0]).toMatchObject({ where: { showBadge: true } });
  });
});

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
    db.user.findMany.mockResolvedValue(users);
    db.worldMember.findMany.mockImplementation(async ({ where }: { where: { userId: string | { in: string[] } } }) =>
      memberships.filter((row) => (typeof where.userId === 'string' ? row.userId === where.userId : where.userId.in.includes(row.userId))),
    );
  });

  it('sends out those who may no longer enter, guests included, and nobody else', async () => {
    fetchMock.mockImplementation(async (url: URL) =>
      url.pathname === '/room/people'
        ? new Response(JSON.stringify({ userUuids: ['u-ali', 'u-omar', 'u-owner', 'guest-1'] }))
        : new Response('ok'),
    );
    await turnAwayThoseInside({ id: 'finance' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[1] as [URL, RequestInit];
    expect(url.pathname).toBe('/room/turn-away');
    expect(JSON.parse(init.body as string)).toMatchObject({
      roomUrl: 'https://play.test/@/acme/hq/finance',
      userUuids: ['u-omar', 'guest-1'],
      screen: { title: 'You can’t stay in Finance' },
    });
  });

  it('looks only at rooms that are not public', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ userUuids: [] })));
    await turnAwayThoseInside({ id: 'finance' });
    expect(db.room.findMany.mock.calls[0][0]).toMatchObject({ where: { AND: [{ id: 'finance' }, { isPublic: false }] } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never fails the change when the game cannot be reached', async () => {
    fetchMock.mockRejectedValue(new Error('down'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(turnAwayThoseInside({ id: 'finance' })).resolves.toBeUndefined();
  });
});
