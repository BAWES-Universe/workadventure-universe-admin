/** @jest-environment node */
import { NextRequest } from 'next/server';
import { GET, POST } from '@/app/api/admin/worlds/[id]/uploads/route';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { permissionsForWorld } from '@/lib/roles';
import { PERMISSIONS } from '@/lib/permissions';

jest.mock('@/lib/db', () => ({
  prisma: {
    world: { findUnique: jest.fn() },
    ban: { findFirst: jest.fn() },
    worldMember: { findUnique: jest.fn() },
  },
}));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/roles', () => ({ permissionsForWorld: jest.fn() }));
jest.mock('@/lib/moderation', () => ({ bansCoveringWorld: () => ({}) }));
jest.mock('@/lib/access-scope', () => ({ memberWorldIdsOf: async () => new Set<string>() }));
jest.mock('@/lib/room-wam', () => ({
  configuredPlayUrl: () => 'https://play.test',
  roomWamAddresses: (storage: string, host: string, u: string, w: string, room: string) => [
    { url: `${storage}/${host}/${u}/${w}/${room}/map.wam`, path: `${host}/${u}/${w}/${room}/map.wam` },
  ],
  // The first room has no saved map yet
  findRoomWam: async (_storage: string, _token: string, [address]: { url: string }[]) =>
    address.url.includes('/empty/') ? undefined : address,
}));

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;
const WORLD = {
  id: 'w1', slug: 'hq', universeId: 'u1', isPublic: true,
  universe: { id: 'u1', slug: 'bawes', ownerId: 'owner', isPublic: true },
  rooms: [
    { slug: 'empty', name: 'Empty', wamUrl: null },
    { slug: 'lobby', name: 'Lobby', wamUrl: null },
  ],
};
const UPLOAD = {
  id: 'shelf', name: 'Bookcase', tags: ['Furniture'], depthOffset: 0, ownerId: 'uuid-omar', ownerName: 'Omar',
  pictures: [{ id: 'shelf', imagePath: 'a shelf.png', direction: 'Down', color: '' }],
  places: [{ pathInWorld: 'lobby/map.wam', count: 2 }],
};
const params = { params: Promise.resolve({ id: 'w1' }) };
const realFetch = global.fetch;
const storage = jest.fn();

const get = () => GET(new NextRequest('https://orbit.test/api/admin/worlds/w1/uploads'), params);
function post(change: unknown, file?: Blob) {
  const form = new FormData();
  form.set('change', JSON.stringify(change));
  if (file) form.set('file', file, 'new.png');
  return POST(new NextRequest('https://orbit.test/api/admin/worlds/w1/uploads', { method: 'POST', body: form }), params);
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.PUBLIC_MAP_STORAGE_URL = 'https://storage.test/map-storage/';
  process.env.MAP_STORAGE_API_TOKEN = 'secret';
  (getSessionUser as jest.Mock).mockResolvedValue({ id: 'omar', uuid: 'uuid-omar', name: 'Omar', email: 'o@x.test', tags: [], isSuperAdmin: false });
  db.world.findUnique.mockResolvedValue(WORLD);
  db.ban.findFirst.mockResolvedValue(null);
  db.worldMember.findUnique.mockResolvedValue({ tags: ['member'] });
  (permissionsForWorld as jest.Mock).mockResolvedValue(BigInt(0));
  storage.mockResolvedValue({ ok: true, status: 200, json: async () => ({ uploads: [UPLOAD] }) });
  global.fetch = storage;
});
afterAll(() => {
  global.fetch = realFetch;
});

describe('a world’s uploads', () => {
  it('asks map storage as this person, and names the rooms', async () => {
    const response = await get();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.canEdit).toBe(false);
    expect(body.uploads[0]).toMatchObject({
      mine: true,
      places: [{ room: 'Lobby', count: 2 }],
      pictures: [{ id: 'shelf', url: 'https://storage.test/map-storage/bawes/hq/assets/entities/a%20shelf.png' }],
    });
    const [url, init] = storage.mock.calls[0];
    expect(url).toBe('https://storage.test/map-storage/uploads/list');
    expect(init.headers.Authorization).toBe('Bearer secret');
    expect(JSON.parse(init.body)).toEqual({
      mapUrl: 'https://storage.test/map-storage/play.test/bawes/hq/lobby/map.wam',
      user: { uuid: 'uuid-omar', name: 'Omar', tags: ['member'], canEdit: false },
    });
  });

  it('says a map editor may edit', async () => {
    const editMaps = PERMISSIONS.find((permission) => permission.key === 'EDIT_MAPS')!;
    (permissionsForWorld as jest.Mock).mockResolvedValue(BigInt(1) << BigInt(editMaps.bit));
    expect((await (await get()).json()).canEdit).toBe(true);
  });

  it('keeps out someone signed out, banned, or who may not see the world', async () => {
    db.ban.findFirst.mockResolvedValue({ id: 'ban' });
    expect((await get()).status).toBe(403);
    expect((await post({ type: 'delete', id: 'shelf' })).status).toBe(403);
    db.world.findUnique.mockResolvedValue({ ...WORLD, isPublic: false });
    expect((await get()).status).toBe(404);
    (getSessionUser as jest.Mock).mockResolvedValue(null);
    expect((await get()).status).toBe(401);
    expect(storage).not.toHaveBeenCalled();
  });

  it('sends a change on with who asks, and never takes the person from the browser', async () => {
    const response = await post({ type: 'delete', id: 'shelf', user: { uuid: 'someone', canEdit: true } });
    expect(response.status).toBe(200);
    const [url, init] = storage.mock.calls[0];
    expect(url).toBe('https://storage.test/map-storage/uploads/change');
    expect(JSON.parse((init.body as FormData).get('request') as string)).toEqual({
      mapUrl: expect.stringContaining('/lobby/map.wam'),
      user: { uuid: 'uuid-omar', name: 'Omar', tags: ['member'], canEdit: false },
      change: { type: 'delete', id: 'shelf' },
    });
  });

  it('needs a picture to replace one, and passes it on', async () => {
    const change = { type: 'replace', id: 'shelf', fileName: 'new.png' };
    expect((await post(change)).status).toBe(400);
    expect((await post({ ...change, fileName: '../new.png' }, new Blob(['x']))).status).toBe(400);
    expect((await post(change, new Blob(['x']))).status).toBe(200);
    expect((storage.mock.calls[0][1].body as FormData).get('file')).toBeTruthy();
  });

  it('explains a refusal', async () => {
    storage.mockResolvedValue({ ok: false, status: 403, json: async () => ({ error: 'is not allowed' }) });
    const refused = await post({ type: 'delete', id: 'shelf' });
    expect(refused.status).toBe(403);
    expect((await refused.json()).error).toContain('map editor');
    storage.mockResolvedValue({ ok: false, status: 409, json: async () => ({ error: 'The new picture does not have the same size' }) });
    expect((await (await post({ type: 'delete', id: 'shelf' })).json()).error).toContain('same size');
  });
});
