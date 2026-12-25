/**
 * A settings page left open, or one from before an update, sends what it showed back with every Save. It must not
 * put an old address, visibility or map back (lib/stale-save.ts).
 */
import { NextRequest } from 'next/server';

jest.mock('@/lib/db', () => ({
  prisma: {
    universe: { findUnique: jest.fn(), update: jest.fn(), delete: jest.fn() },
    world: { findUnique: jest.fn(), update: jest.fn(), delete: jest.fn() },
    room: { findUnique: jest.fn(), update: jest.fn(), delete: jest.fn() },
    roomTemplateMap: { findUnique: jest.fn() },
    bot: { findMany: jest.fn().mockResolvedValue([]) }, // Hide bot conversations (#435): no bot hides, so a delete is just the delete
    user: { findUnique: jest.fn() },
    ownershipOffer: { findUnique: jest.fn().mockResolvedValue(null) },
    worldMember: { findMany: jest.fn(), findFirst: jest.fn() },
    favorite: { groupBy: jest.fn(), findMany: jest.fn(), count: jest.fn().mockResolvedValue(0), findFirst: jest.fn() },
  },
}));

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/woka-avatar', () => ({ wokaLayersFor: jest.fn().mockResolvedValue([]) }));

import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { PATCH as patchUniverse } from '@/app/api/admin/universes/[id]/route';
import { PATCH as patchWorld } from '@/app/api/admin/worlds/[id]/route';
import { PATCH as patchRoom } from '@/app/api/admin/rooms/[id]/route';

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;

const ROOT_UUID = '3f1c7a5e-9a52-4a52-8d3b-0c0f6d2f9a11';

const SESSIONS = {
  owner: { id: 'u-owner', uuid: 'uuid-owner', email: 'owner@example.test', name: 'Owner', tags: [], isSuperAdmin: false },
  stranger: { id: 'u-stranger', uuid: 'uuid-stranger', email: 's@example.test', name: 'Stranger', tags: [], isSuperAdmin: false },
  root: { id: ROOT_UUID, uuid: 'uuid-root', email: 'root@example.test', name: 'Root', tags: [], isSuperAdmin: true },
};
type Who = keyof typeof SESSIONS;

function req(url: string, as: Who, method = 'GET', body?: unknown) {
  return new NextRequest(`http://localhost:3333${url}`, {
    method,
    headers: { Authorization: `Bearer session-${as}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}
const params = (id: string) => ({ params: Promise.resolve({ id }) });

const universeRow = {
  id: 'un-1', slug: 'u', name: 'U', isPublic: true, featured: false, ownerId: 'u-owner',
  owner: { id: 'u-owner', name: 'Owner', email: 'owner@example.test' },
  worlds: [],
};
const worldRow = {
  id: 'w-1', slug: 'w', name: 'W', isPublic: true, featured: false, universeId: 'un-1',
  universe: { id: 'un-1', name: 'U', slug: 'u', ownerId: 'u-owner', isPublic: true },
  rooms: [], _count: { members: 0 },
};
const roomRow = {
  id: 'r-1', slug: 'r', name: 'R', isPublic: true, mapUrl: null, worldId: 'w-1', templateMap: null,
  world: { id: 'w-1', name: 'W', slug: 'w', isPublic: true, universe: { id: 'un-1', name: 'U', slug: 'u', ownerId: 'u-owner', isPublic: true } },
};

beforeAll(() => {
  process.env.ADMIN_API_TOKEN = 'test-admin-token';
  // A developer's own .env must not send these cases to a real map store.
  delete process.env.PUBLIC_MAP_STORAGE_URL;
  delete process.env.MAP_STORAGE_API_TOKEN;
  delete process.env.PLAY_URL;
});

beforeEach(() => {
  jest.clearAllMocks();
  (getSessionUser as jest.Mock).mockImplementation((request: NextRequest) => {
    const who = request.headers.get('authorization')?.replace('Bearer session-', '') as Who | undefined;
    return Promise.resolve(who && who in SESSIONS ? SESSIONS[who] : null);
  });
  db.worldMember.findMany.mockResolvedValue([]);
  db.worldMember.findFirst.mockResolvedValue(null);
  db.favorite.groupBy.mockResolvedValue([]);
  db.favorite.count.mockResolvedValue(0);
  db.universe.findUnique.mockResolvedValue(universeRow);
  db.world.findUnique.mockResolvedValue(worldRow);
  db.room.findUnique.mockResolvedValue(roomRow);
  db.universe.update.mockResolvedValue(universeRow);
  db.world.update.mockResolvedValue(worldRow);
  db.room.update.mockResolvedValue(roomRow);
});

const places = {
  universe: { patch: patchUniverse, url: '/api/admin/universes/un-1', id: 'un-1', row: universeRow },
  world: { patch: patchWorld, url: '/api/admin/worlds/w-1', id: 'w-1', row: worldRow },
  room: { patch: patchRoom, url: '/api/admin/rooms/r-1', id: 'r-1', row: roomRow },
};
type Place = keyof typeof places;

function save(place: Place, body: object, as: Who = 'owner') {
  const { patch, url, id } = places[place];
  return patch(req(url, as, 'PATCH', body), params(id));
}

/** Since the page loaded, someone made the place private and gave it another address. */
function changedSince(place: Place, extra: object = {}) {
  db[place].findUnique.mockImplementation(async ({ where }: { where: { slug?: string; worldId_slug?: unknown; universeId_slug?: unknown } }) =>
    // The "is that address taken?" lookup finds nothing.
    where.slug || where.worldId_slug || where.universeId_slug
      ? null
      : { ...places[place].row, slug: 'new-address', isPublic: false, ...extra });
}

const old = { universe: 'u', world: 'w', room: 'r' };

describe.each(['universe', 'world', 'room'] as Place[])('saving a %s from a stale page', (place) => {
  it.each([
    ['visibility', { isPublic: true }],
    ['address', { slug: old[place] }],
  ])('refuses to put the old %s back, whether or not the page says what it loaded', async (_name, change) => {
    changedSince(place);
    for (const loaded of [undefined, { slug: old[place], isPublic: true }]) {
      const response = await save(place, { name: 'New name', ...change, loaded });
      expect(response.status).toBe(409);
      // Only a page that says what it loaded shows that someone else changed it.
      const what = loaded ? `Someone else changed this ${place}` : 'This page is out of date';
      expect(await response.json()).toEqual({ error: `${what}. What you typed is still here. Copy it first, then reload.` });
    }
    expect(db[place].update).not.toHaveBeenCalled();
  });

  it('saves a change to something else', async () => {
    changedSince(place);
    expect((await save(place, { name: 'New name', loaded: { slug: old[place], isPublic: true } })).status).toBe(200);
    expect(db[place].update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ name: 'New name' }) }));
  });

  it('takes a visibility change from a page that loaded what is saved now', async () => {
    expect((await save(place, { isPublic: false, loaded: { isPublic: true } })).status).toBe(200);
    expect(db[place].update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ isPublic: false }) }));
  });

  it('lets the admin token change it without saying what it loaded', async () => {
    const { patch, url, id } = places[place];
    const request = new NextRequest(`http://localhost:3333${url}`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer test-admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ isPublic: false }),
    });
    expect((await patch(request, params(id))).status).toBe(200);
  });
});

it.each(['hideBotConversations', 'allowVisitingBricks'])('refuses to put an old %s back on a universe', async (setting) => {
  db.universe.findUnique.mockResolvedValue({ ...universeRow, [setting]: true });
  expect((await save('universe', { [setting]: false, loaded: { [setting]: false } })).status).toBe(409);
  expect(db.universe.update).not.toHaveBeenCalled();
});

it.each([
  ['a typed address', { mapUrl: 'https://maps.example.test/old.tmj', templateMapId: null }],
  ['a typed address alone', { mapUrl: 'https://maps.example.test/old.tmj' }],
])('refuses to put an old map back on a room (%s)', async (_name, selection) => {
  db.room.findUnique.mockResolvedValue({ ...roomRow, mapUrl: 'https://maps.example.test/new.tmj', templateMapId: null });
  const response = await save('room', { ...selection, loaded: { mapUrl: 'https://maps.example.test/old.tmj', templateMapId: null } });
  expect(response.status).toBe(409);
  expect(db.room.update).not.toHaveBeenCalled();
});

it.each(['hideBotConversations', 'allowVisitingBricks'])('takes a change to %s from a page that loaded what is saved', async (setting) => {
  db.universe.findUnique.mockResolvedValue({ ...universeRow, [setting]: true });
  expect((await save('universe', { [setting]: false, loaded: { [setting]: true } })).status).toBe(200);
  expect(db.universe.update).toHaveBeenCalledWith(expect.objectContaining({ data: { [setting]: false } }));
});

it('does not write an unchanged visibility or address back', async () => {
  for (const place of ['universe', 'world', 'room'] as Place[]) {
    expect((await save(place, { name: 'N', slug: old[place], isPublic: true })).status).toBe(200);
    expect(db[place].update).toHaveBeenCalledWith(expect.objectContaining({ data: { name: 'N' } }));
  }
});

describe('a room on a template map', () => {
  const url = 'https://maps.example.test/office.tmj';
  const [first, second] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
  beforeEach(() => {
    // Two templates that share one map address: only the template id tells them apart.
    db.roomTemplateMap.findUnique.mockResolvedValue({ mapUrl: url, isActive: true });
    db.room.findUnique.mockResolvedValue({ ...roomRow, mapUrl: url, templateMapId: second });
  });

  it('refuses to put the old template back', async () => {
    for (const loaded of [undefined, { mapUrl: url, templateMapId: first }]) {
      expect((await save('room', { templateMapId: first, loaded })).status).toBe(409);
    }
    expect(db.room.update).not.toHaveBeenCalled();
  });

  it('refuses to take the room off a template the page never saw', async () => {
    const loaded = { mapUrl: url, templateMapId: first };
    expect((await save('room', { mapUrl: 'https://maps.example.test/other.tmj', loaded })).status).toBe(409);
    expect(db.room.update).not.toHaveBeenCalled();
  });

  it.each([
    ['a page that chose it again', { mapUrl: url, templateMapId: second }],
    ['an old page that only repeats it', undefined],
  ])('takes the saved template from %s', async (_name, loaded) => {
    expect((await save('room', { templateMapId: second, loaded })).status).toBe(200);
    expect(db.room.update).toHaveBeenCalled();
  });
});
