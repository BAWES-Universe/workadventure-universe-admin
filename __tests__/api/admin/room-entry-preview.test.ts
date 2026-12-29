/**
 * @jest-environment node
 */
import { NextRequest } from 'next/server';

jest.mock('@/lib/db', () => ({
  prisma: {
    room: { findUnique: jest.fn(), findFirst: jest.fn() },
    roomAccess: { groupBy: jest.fn(async () => []) },
    user: { findMany: jest.fn() },
    ban: { findMany: jest.fn(async () => []) }, worldMember: { findMany: jest.fn(), findFirst: jest.fn() },
    role: { findMany: jest.fn() },
    userPreference: { findMany: jest.fn() },
    friendship: { findMany: jest.fn() },
  },
}));
jest.mock('@/lib/access-scope', () => ({
  getViewer: jest.fn(),
  memberWorldIdsOf: jest.fn(async () => new Set(['w'])),
}));
jest.mock('@/lib/role-access', () => ({ accessFor: jest.fn(async () => null) }));
jest.mock('@/lib/woka-avatar', () => ({ wokaLayersForMany: jest.fn(async () => new Map()) }));

import { POST } from '@/app/api/admin/rooms/[id]/entry/route';
import { getViewer } from '@/lib/access-scope';
import { prisma } from '@/lib/db';

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;
const realFetch = global.fetch;
const env = { ...process.env };

const room = {
  id: 'finance',
  slug: 'finance',
  name: 'Finance',
  isPublic: false,
  enterRoleIds: [],
  world: { id: 'w', name: 'HQ', slug: 'hq', isPublic: false, universeId: 'u', universe: { slug: 'acme', isPublic: false, ownerId: 'owner' } },
};
const person = (id: string, name: string) => ({ id, uuid: `u-${id}`, email: `${id}@x.test`, name, isGuest: false });
const member = (userId: string, ...tags: string[]) => ({ userId, worldId: 'w', tags: [...tags, 'member'], world: { universeId: 'u' } });

const ask = (body: unknown) =>
  POST(new NextRequest('http://orbit.test/api/admin/rooms/finance/entry', { method: 'POST', body: JSON.stringify(body) }), {
    params: Promise.resolve({ id: 'finance' }),
  });

beforeEach(() => {
  jest.clearAllMocks();
  process.env.PLAY_URL = 'https://play.test';
  process.env.ADMIN_API_TOKEN = 'token';
  global.fetch = jest.fn(async (_url: unknown, init: RequestInit) => {
    const { roomUrls } = JSON.parse(init.body as string) as { roomUrls: string[] };
    return new Response(JSON.stringify({ people: Object.fromEntries(roomUrls.map((url) => [url, ['u-ali', 'u-omar', 'u-sara']])) }));
  }) as unknown as typeof fetch;
  jest.mocked(getViewer).mockResolvedValue({ kind: 'user', user: { id: 'owner', isSuperAdmin: false } } as never);
  db.room.findUnique.mockResolvedValue(room);
  db.role.findMany.mockResolvedValue([
    { id: 'r-c', universeId: 'u', key: 'accountant', name: 'Accountant', color: '#0f0', showBadge: true, position: 20, permissions: BigInt(0) },
    { id: 'r-m', universeId: 'u', key: 'member', name: 'Member', color: '#a0f', showBadge: true, position: 1, permissions: BigInt(0) },
  ]);
  db.user.findMany.mockResolvedValue([person('ali', 'Ali'), person('omar', 'Omar'), person('sara', 'Sara')]);
  db.worldMember.findMany.mockResolvedValue([member('ali', 'accountant'), member('omar'), member('sara')]);
  db.userPreference.findMany.mockResolvedValue([{ userId: 'sara', key: 'people.shareRoom', value: 'nobody' }]);
  db.friendship.findMany.mockResolvedValue([]);
});

afterAll(() => {
  global.fetch = realFetch;
  process.env = env;
});

it('names who would leave, and only counts someone who hides where they are', async () => {
  const body = await (await ask({ isPublic: false, enterRoleIds: ['r-c'] })).json();
  expect(body.leaving).toEqual([{ name: 'Omar', woka: [], role: { name: 'Member', color: '#a0f' }, inTalk: false }]);
  expect(body.unnamed).toBe(1);
});

it('marks who is in a talk right now', async () => {
  global.fetch = jest.fn(async (_url: unknown, init: RequestInit) => {
    const { roomUrls } = JSON.parse(init.body as string) as { roomUrls: string[] };
    const people = Object.fromEntries(roomUrls.map((url) => [url, ['u-ali', 'u-omar']]));
    return new Response(JSON.stringify({ people, talking: ['u-omar'] }));
  }) as unknown as typeof fetch;
  const body = await (await ask({ isPublic: false, enterRoleIds: ['r-c'] })).json();
  expect(body.leaving).toEqual([expect.objectContaining({ name: 'Omar', inTalk: true })]);
});

it('is only for the people who can save the room', async () => {
  jest.mocked(getViewer).mockResolvedValue({ kind: 'user', user: { id: 'omar', isSuperAdmin: false } } as never);
  db.worldMember.findFirst.mockResolvedValue(null);
  expect((await ask({ isPublic: false })).status).toBe(404);
  expect(global.fetch).not.toHaveBeenCalled();
});
