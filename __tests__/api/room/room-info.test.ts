/**
 * Room info names a room for the game's servers: room, world and universe names, plus the universe's own shade.
 * A room that is not public is named only to a caller holding ADMIN_API_TOKEN.
 */
import { NextRequest } from 'next/server';

jest.mock('@/lib/db', () => ({
  prisma: { room: { findFirst: jest.fn() } },
}));

import { prisma } from '@/lib/db';
import { universeColour } from '@/lib/universe-colour';
import { GET } from '@/app/api/room/info/route';

const findFirst = (prisma as unknown as { room: { findFirst: jest.Mock } }).room.findFirst;

const ask = (slug?: string, authorization?: string) =>
  GET(
    new NextRequest(`http://localhost/api/room/info${slug === undefined ? '' : `?slug=${encodeURIComponent(slug)}`}`, {
      headers: authorization ? { authorization } : {},
    }),
  );

const TOKEN = 'test-admin-token';

/** A stored room, public at every level unless a level is named. */
const stored = (
  names: { room: string; world: string; universe: string; universeId: string },
  privacy: { room?: boolean; world?: boolean; universe?: boolean; enterRoleIds?: string[] } = {},
) => ({
  name: names.room,
  isPublic: !privacy.room,
  enterRoleIds: privacy.enterRoleIds ?? [],
  world: {
    name: names.world,
    isPublic: !privacy.world,
    universe: { id: names.universeId, name: names.universe, isPublic: !privacy.universe },
  },
});

const FINANCE = { room: 'Finance', world: 'Office', universe: 'BAWES', universeId: 'u-bawes' };

describe('GET /api/room/info', () => {
  const originalToken = process.env.ADMIN_API_TOKEN;

  beforeEach(() => {
    findFirst.mockReset();
    process.env.ADMIN_API_TOKEN = TOKEN;
  });

  afterAll(() => {
    if (originalToken === undefined) delete process.env.ADMIN_API_TOKEN;
    else process.env.ADMIN_API_TOKEN = originalToken;
  });

  it('returns the names and the universe colour Orbit uses for that universe', async () => {
    findFirst.mockResolvedValue(stored({ room: 'Headquarters', world: 'Office', universe: 'BAWES', universeId: 'u-bawes' }));

    const response = await ask('bawes/office/hq');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      roomName: 'Headquarters',
      worldName: 'Office',
      universeName: 'BAWES',
      universeColour: universeColour('u-bawes'),
    });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { slug: 'hq', world: { slug: 'office', universe: { slug: 'bawes' } } },
        select: expect.objectContaining({
          isPublic: true,
          world: {
            select: { name: true, isPublic: true, universe: { select: { id: true, name: true, isPublic: true } } },
          },
        }),
      }),
    );
  });

  it('keeps the same colour for the same universe on every call', async () => {
    findFirst.mockResolvedValue(stored({ room: 'Lobby', world: 'Town', universe: 'Forty Two', universeId: 'u-42' }));

    const first = await (await ask('forty-two/town/lobby')).json();
    const second = await (await ask('forty-two/town/lobby')).json();

    expect(first.universeColour).toMatch(/^#[0-9a-f]{6}$/);
    expect(second.universeColour).toBe(first.universeColour);
  });

  it.each(['room', 'world', 'universe'] as const)(
    'answers a room whose %s is private like a missing one, without the admin token',
    async (level) => {
      findFirst.mockResolvedValueOnce(null);
      const missing = await ask('bawes/office/finance');
      const missingBody = await missing.json();

      findFirst.mockResolvedValue(stored(FINANCE, { [level]: true }));
      for (const authorization of [undefined, 'Bearer wrong-token', 'Bearer ']) {
        const response = await ask('bawes/office/finance', authorization);
        expect(response.status).toBe(missing.status);
        expect(await response.json()).toEqual(missingBody);
      }
    },
  );

  it.each(['room', 'world', 'universe'] as const)(
    'names a room whose %s is private to a caller holding the admin token',
    async (level) => {
      findFirst.mockResolvedValue(stored(FINANCE, { [level]: true }));

      const response = await ask('bawes/office/finance', `Bearer ${TOKEN}`);

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ roomName: 'Finance', worldName: 'Office', universeName: 'BAWES' });
    },
  );

  it('keeps a private room unnamed, not failing, when no admin token is configured', async () => {
    delete process.env.ADMIN_API_TOKEN;
    findFirst.mockResolvedValue(stored(FINANCE, { room: true }));

    expect((await ask('bawes/office/finance', `Bearer ${TOKEN}`)).status).toBe(404);
  });

  it('does not name a room open to chosen roles only, and tells the game it is one', async () => {
    findFirst.mockResolvedValue(stored(FINANCE, { room: true, enterRoleIds: ['r-accountant'] }));

    const body = await (await ask('bawes/office/finance', `Bearer ${TOKEN}`)).json();

    expect(body).toMatchObject({ restricted: true, roomName: 'Private room', worldName: 'Office' });
    expect((await ask('bawes/office/finance')).status).toBe(404);
  });

  it('answers 404 for a room that does not exist', async () => {
    findFirst.mockResolvedValue(null);

    expect((await ask('nope/nope/nope')).status).toBe(404);
  });

  it('answers 400 without a slug or with a slug that is not universe/world/room', async () => {
    expect((await ask()).status).toBe(400);
    expect((await ask('only/two')).status).toBe(400);
    expect(findFirst).not.toHaveBeenCalled();
  });
});
