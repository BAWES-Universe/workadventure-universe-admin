import { NextRequest } from 'next/server';
import { GET as visit } from '@/app/api/map/route';
import { PATCH } from '@/app/api/admin/rooms/[id]/route';
import { prisma } from '@/lib/db';

jest.mock('@/lib/db', () => ({
  prisma: {
    room: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
    $transaction: (run: (db: unknown) => Promise<unknown>) => run(prisma),
  },
}));
jest.mock('@/lib/auth', () => ({ requireAuth: jest.fn() }));
jest.mock('@/lib/oidc', () => ({ validateAccessToken: jest.fn() }));
jest.mock('@/lib/bot-privacy', () => ({}));
jest.mock('@/lib/access-scope', () => ({}));

const play = 'https://play.example.test';
const storage = 'https://storage.example.test';
const canonical = storage + '/play.example.test/u/w/r/map.wam';
const mapUrl = play + '/new.tmj';
const room = {
  id: 'room', slug: 'r', name: 'Room', isPublic: true, mapUrl: play + '/old.tmj', wamUrl: null,
  worldId: 'world', world: { slug: 'w', isPublic: true, universe: { slug: 'u', isPublic: true } },
};

function save(body: object) {
  return PATCH(new NextRequest(play + '/api/admin/rooms/room', {
    method: 'PATCH', headers: { authorization: 'Bearer ' + process.env.ADMIN_API_TOKEN }, body: JSON.stringify(body),
  }), { params: Promise.resolve({ id: room.id }) });
}
const openRoom = () => visit(new NextRequest(play + '/api/map?playUri=https://alias.example.test/@/u/w/r'));

beforeEach(() => {
  jest.clearAllMocks();
  jest.replaceProperty(process, 'env', {
    ...process.env, DEFAULT_DOMAIN: 'other.example.test', PLAY_URL: play,
    PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: 'test',
  });
  (prisma.room.findUnique as jest.Mock).mockResolvedValue(room);
  (prisma.room.findFirst as jest.Mock).mockResolvedValue(room);
  (prisma.room.update as jest.Mock).mockImplementation(async ({ data }) => ({ ...room, ...data }));
  jest.spyOn(global, 'fetch').mockImplementation(async (url) =>
    String(url).endsWith('/maps') ? Response.json({ maps: {} }) : new Response(null, { status: 200 })
  );
});
afterEach(() => jest.restoreAllMocks());

it('keeps visits via aliases, new rooms and map switches on the public play host', async () => {
  expect((await (await openRoom()).json()).wamUrl).toBe(canonical);
  expect((await save({ mapUrl })).status).toBe(200);
  expect(fetch).toHaveBeenCalledWith(canonical, expect.objectContaining({ method: 'PATCH' }));
});

it.each(['../other', 'a/b', 'a?b', 'a#b', '%2e%2e'])('rejects an ambiguous room segment %s before storage', async slug => {
  expect((await save({ slug, mapUrl })).status).toBe(400);
  expect(fetch).not.toHaveBeenCalled();
  expect(prisma.room.update).not.toHaveBeenCalled();
});

it('refuses to adopt an occupied address on a slug change', async () => {
  (prisma.room.findUnique as jest.Mock).mockResolvedValueOnce(room).mockResolvedValueOnce(null);
  expect((await save({ slug: 'vacated', mapUrl })).status).toBe(409);
  expect(fetch).toHaveBeenCalledWith(canonical.replace('/r/', '/vacated/'), expect.objectContaining({ method: 'HEAD' }));
  expect(prisma.room.update).not.toHaveBeenCalled();
});

it('never returns an obsolete address if the room identity guard fails', async () => {
  delete process.env.DEFAULT_DOMAIN;
  jest.mocked(fetch).mockResolvedValueOnce(Response.json({ maps: {} })).mockResolvedValueOnce(new Response(null, { status: 404 }));
  (prisma.room.update as jest.Mock).mockRejectedValueOnce(Object.assign(new Error('Gone'), { code: 'P2025' }));
  const result = await openRoom();
  expect(result.status).toBe(409);
  expect((await result.json()).wamUrl).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each([true, false])('checks the file on a lost PATCH response (applied: %s)', async applied => {
  jest.mocked(fetch).mockImplementation(async (_url, init) => {
    if (init?.method === 'PATCH') throw new DOMException('timeout', 'TimeoutError');
    return Response.json({ mapUrl: applied ? mapUrl : room.mapUrl });
  });
  expect((await save({ mapUrl })).status).toBe(applied ? 200 : 503);
  expect(jest.mocked(fetch).mock.calls.map(([, init]) => init?.method)).toEqual(['HEAD', 'PATCH', 'GET']);
});

it('keeps a bound legacy play host on visits and Save without contacting the stored origin', async () => {
  const legacy = { ...room, wamUrl: 'https://retired.example.test/data/alias.example.test/u/w/r/map.wam' };
  (prisma.room.findFirst as jest.Mock).mockResolvedValueOnce(legacy);
  (prisma.room.findUnique as jest.Mock).mockResolvedValueOnce(legacy);
  (prisma.room.update as jest.Mock).mockImplementation(async ({ data }) => ({ ...legacy, ...data }));
  const address = storage + '/alias.example.test/u/w/r/map.wam';
  expect((await (await openRoom()).json()).wamUrl).toBe(address);
  expect((await save({ mapUrl })).status).toBe(200);
  expect(fetch).toHaveBeenCalledWith(address, expect.objectContaining({ method: 'PATCH' }));
  expect(jest.mocked(fetch).mock.calls.every(([url]) => String(url).startsWith(storage + '/'))).toBe(true);
});

it('finds existing DEFAULT_DOMAIN placements before creating a blank file', async () => {
  const oldPath = storage + '/other.example.test/u/w/r/map.wam';
  jest.mocked(fetch).mockImplementation(async url => String(url).endsWith('/maps') ?
    Response.json({ maps: {} }) : new Response(null, { status: url === oldPath ? 200 : 404 }));
  expect((await (await openRoom()).json()).wamUrl).toBe(oldPath);
  expect(jest.mocked(fetch).mock.calls.every(([, init]) => init?.method !== 'PUT')).toBe(true);
});

it('records the file link on a direct switch even if there was no details reload', async () => {
  expect((await save({ mapUrl })).status).toBe(200);
  expect(prisma.room.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ wamUrl: canonical }),
  }));
});

it('recovers a confirmed switch after a failed commit with one guarded database write and no storage retry', async () => {
  const tx = jest.spyOn(prisma, '$transaction').mockImplementationOnce(async (run: (db: typeof prisma) => Promise<unknown>) => {
    await run(prisma);
    throw new Error('Commit failed');
  });
  try {
    expect((await save({ mapUrl })).status).toBe(200);
    const last = (prisma.room.update as jest.Mock).mock.calls.at(-1)[0];
    expect(last.where).toMatchObject({ id: room.id, slug: room.slug, worldId: room.worldId, mapUrl: room.mapUrl });
    expect(last.data).toMatchObject({ wamUrl: canonical, mapUrl });
    expect(jest.mocked(fetch).mock.calls.map(([, init]) => init?.method)).toEqual(['HEAD', 'PATCH']);
  } finally {
    tx.mockRestore();
  }
});
