/**
 * GET /api/bots/:id/places: the rooms a Brick may show to the person it is talking to. Only rooms that person may
 * enter, looked for in the Brick's universe and their own places.
 */
import { NextRequest } from 'next/server';

jest.mock('@/lib/db', () => ({
  prisma: {
    bot: { findUnique: jest.fn() },
    user: { findFirst: jest.fn() },
    worldMember: { findMany: jest.fn() },
    room: { findMany: jest.fn() },
    roomAccess: { groupBy: jest.fn() },
    ban: { findMany: jest.fn() },
  },
}));
// Which universes the Brick is in right now is tried against a real database (bot-places-db.test.ts)
jest.mock('@/lib/brick-visit', () => ({ universesOfBrick: jest.fn(async () => []) }));
jest.mock('@/lib/system-user', () => ({ hiddenSystemOwnerId: jest.fn(async () => null) }));
process.env.BOT_SERVICE_TOKEN = 'test-bot-token';

import { prisma } from '@/lib/db';
import { hiddenSystemOwnerId } from '@/lib/system-user';
import { GET } from '@/app/api/bots/[id]/places/route';

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;

function ask(query: Record<string, string>, authorized = true) {
  const url = new URL('http://localhost:3333/api/bots/b1/places');
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  const headers: Record<string, string> = {};
  if (authorized) headers.Authorization = `Bearer ${process.env.BOT_SERVICE_TOKEN}`;
  return GET(new NextRequest(url, { headers }), { params: Promise.resolve({ id: 'b1' }) });
}

function room(name: string, over: { isPublic?: boolean; world?: string; picture?: string; universe?: string } = {}) {
  const world = over.world ?? 'office';
  const universe = over.universe ?? 'acme';
  return {
    id: `room-${world}-${name}`,
    name,
    slug: name.toLowerCase(),
    description: null,
    isPublic: over.isPublic ?? true,
    templateMap: over.picture ? { previewImageUrl: over.picture } : null,
    world: {
      id: `w-${world}`,
      name: world[0].toUpperCase() + world.slice(1),
      slug: world,
      isPublic: true,
      universeId: `u-${universe}`,
      universe: { name: universe[0].toUpperCase() + universe.slice(1), slug: universe, isPublic: true, ownerId: 'owner' },
    },
  };
}

const places = async (response: Response) => (await response.json()).places;

beforeEach(() => {
  jest.clearAllMocks();
  process.env.PLAY_URL = 'https://play.example.test';
  db.bot.findUnique.mockResolvedValue({ enabled: true, deletedAt: null, room: { world: { id: 'w-office', universeId: 'u-acme' } } });
  db.user.findFirst.mockResolvedValue(null);
  db.worldMember.findMany.mockResolvedValue([]);
  db.ban.findMany.mockResolvedValue([]);
  db.roomAccess.groupBy.mockResolvedValue([]);
  db.room.findMany.mockResolvedValue([
    room('Lounge', { picture: 'https://cdn.example.test/lounge.png' }),
    room('Vault', { isPublic: false }),
    room('Lobby', { world: 'garden' }),
  ]);
});

describe('GET /api/bots/:id/places', () => {
  it('needs the service token', async () => {
    expect((await ask({ userId: 'x' }, false)).status).toBe(401);
    expect(db.room.findMany).not.toHaveBeenCalled();
  });

  it('gives a guest public rooms only, with the address, names and template picture', async () => {
    const response = await ask({ userId: 'guest-1' });
    expect(response.status).toBe(200);
    expect(await places(response)).toEqual([
      {
        roomUrl: 'https://play.example.test/@/acme/office/lounge',
        room: 'Lounge',
        world: 'Office',
        universe: 'Acme',
        pictureUrl: 'https://cdn.example.test/lounge.png',
      },
      { roomUrl: 'https://play.example.test/@/acme/garden/lobby', room: 'Lobby', world: 'Garden', universe: 'Acme' },
    ]);
    const scope = db.room.findMany.mock.calls[0][0].where.world.universe.OR;
    expect(scope).toEqual([{ id: { in: ['u-acme'] } }]);
  });

  it('shows a members-only room to a member of its world', async () => {
    db.user.findFirst.mockResolvedValue({ id: 'me', email: 'me@example.test', isGuest: false });
    db.worldMember.findMany.mockResolvedValue([{ worldId: 'w-office' }]);
    const found = await places(await ask({ userId: 'me', signedIn: 'true', q: 'vault' }));
    expect(found.map((place: { room: string }) => place.room)).toEqual(['Vault']);
  });

  it('never shows a room of a world the person is banned from', async () => {
    db.user.findFirst.mockResolvedValue({ id: 'me', email: 'me@example.test', isGuest: false });
    db.ban.findMany.mockResolvedValue([{ worldId: 'w-office', universeId: 'u-acme' }]);
    const found = await places(await ask({ userId: 'me', signedIn: 'true' }));
    expect(found.map((place: { room: string }) => place.room)).toEqual(['Lobby']);
  });

  it.each([
    ['member', { id: 'me', email: 'me@example.test', isGuest: false }],
    ['universe owner', { id: 'owner', email: 'owner@example.test', isGuest: false }],
  ])("tells nothing private to whoever only knows a %s's id, without having signed in", async (_who, account) => {
    db.user.findFirst.mockResolvedValue(account);
    db.worldMember.findMany.mockResolvedValue([{ worldId: 'w-office' }]);
    expect(await places(await ask({ userId: account.id, q: 'vault' }))).toEqual([]);
    const byAddress = await ask({ userId: account.id, roomUrl: 'https://play.example.test/@/acme/office/vault' });
    expect((await places(byAddress)).map((place: { room: string }) => place.room)).not.toContain('Vault');
    expect(db.worldMember.findMany).not.toHaveBeenCalled();
    expect(JSON.stringify(db.room.findMany.mock.calls[0][0].where)).not.toContain('ownerId');
  });

  it('keeps a banned guest account out of the world it is banned from', async () => {
    db.user.findFirst.mockResolvedValue({ id: 'visitor', email: null, isGuest: true });
    db.ban.findMany.mockResolvedValue([{ worldId: 'w-office', universeId: 'u-acme' }]);
    const found = await places(await ask({ userId: 'visitor' }));
    expect(found.map((place: { room: string }) => place.room)).toEqual(['Lobby']);
  });

  it('says nothing about a room the person may not enter, asked by its address', async () => {
    db.room.findMany.mockResolvedValue([room('Vault', { isPublic: false })]);
    const response = await ask({ userId: 'guest-1', roomUrl: 'https://play.example.test/@/acme/office/vault' });
    expect(await places(response)).toEqual([]);
  });

  it('matches every word of what was asked against the room, world and universe', async () => {
    const found = await places(await ask({ userId: 'guest-1', q: 'garden lobby' }));
    expect(found.map((place: { room: string }) => place.room)).toEqual(['Lobby']);
  });

  it('shows a super admin the private rooms in the places looked in', async () => {
    process.env.SUPER_ADMINS = 'boss@example.test';
    db.user.findFirst.mockResolvedValue({ id: 'boss', email: 'boss@example.test', isGuest: false });
    const found = await places(await ask({ userId: 'boss', signedIn: 'true', q: 'vault' }));
    expect(found.map((place: { room: string }) => place.room)).toEqual(['Vault']);
    delete process.env.SUPER_ADMINS;
  });

  it("leaves hidden System spaces out of a search, and still answers for one asked by its address", async () => {
    jest.mocked(hiddenSystemOwnerId).mockResolvedValue('owner');
    expect(await places(await ask({ userId: 'guest-1' }))).toEqual([]);
    db.room.findMany.mockResolvedValue([room('Lounge')]);
    const byAddress = await ask({ userId: 'guest-1', roomUrl: 'https://play.example.test/@/acme/office/lounge' });
    expect((await places(byAddress)).map((place: { room: string }) => place.room)).toEqual(['Lounge']);
    jest.mocked(hiddenSystemOwnerId).mockResolvedValue(null);
  });

  it.each([
    ['switched off', { enabled: false, deletedAt: null }],
    ['waiting deleted', { enabled: true, deletedAt: new Date() }],
  ])('answers 404 for a Brick that is %s', async (_why, state) => {
    db.bot.findUnique.mockResolvedValue({ ...state, room: { world: { id: 'w-office', universeId: 'u-acme' } } });
    expect((await ask({ userId: 'guest-1' })).status).toBe(404);
    expect(db.room.findMany).not.toHaveBeenCalled();
  });

  it('answers 404 for a Brick that does not exist', async () => {
    db.bot.findUnique.mockResolvedValue(null);
    expect((await ask({ userId: 'guest-1' })).status).toBe(404);
  });
});
