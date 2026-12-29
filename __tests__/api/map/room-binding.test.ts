import { NextRequest } from 'next/server';
import { GET as visit } from '@/app/api/map/route';
import { PATCH } from '@/app/api/admin/rooms/[id]/route';
import { prisma } from '@/lib/db';

jest.mock('@/lib/db', () => ({
  prisma: {
    room: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), count: jest.fn() },
    roomForward: { findUnique: jest.fn(), deleteMany: jest.fn(), createMany: jest.fn() },
    roomValueMove: { createMany: jest.fn(), findMany: jest.fn(async () => []), deleteMany: jest.fn() },
    roomFileMove: { findMany: jest.fn(async () => []) },
    $queryRaw: jest.fn(async () => [{ id: 'w' }]),
    $executeRaw: jest.fn(),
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

// The DEFAULT_DOMAIN host, where this room has no file.
const elsewhere = (url: unknown) => String(url).startsWith(storage + '/other.example.test/');
const notThere = () => new Response(null, { headers: { 'x-powered-by': 'Express' }, status: 404 });
// A switch looks under both hosts, then patches the file it chose.
const patched = ['HEAD', 'HEAD', 'HEAD', 'PATCH'];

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
  (prisma.room.update as jest.Mock).mockReset().mockImplementation(async ({ data }) => ({ ...room, ...data }));
  jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
    if (String(url).endsWith('/maps')) return Response.json({ maps: {} });
    return elsewhere(url) ? notThere() : Response.json({ mapUrl });
  });
});
afterEach(() => jest.restoreAllMocks());

it('keeps visits via aliases, new rooms and map switches on the public play host', async () => {
  expect((await (await openRoom()).json()).wamUrl).toBe(canonical);
  expect((await save({ mapUrl })).status).toBe(200);
  expect(fetch).toHaveBeenCalledWith(canonical, expect.objectContaining({ method: 'PATCH' }));
});

it('opens the base map without a storage lookup for a legacy parent slug containing consecutive dots', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  (prisma.room.findFirst as jest.Mock).mockResolvedValueOnce({
    ...room, world: { ...room.world, slug: 'old..name' }, wamUrl: canonical,
  });
  const response = await visit(new NextRequest(play + '/api/map?playUri=' + play + '/@/u/old..name/r'));
  expect(response.status).toBe(200);
  const details = await response.json();
  expect(details).toMatchObject({ mapUrl: room.mapUrl, editable: false, group: 'u/old..name' });
  expect(details.wamUrl).toBeUndefined();
  expect(warn).toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(prisma.room.update).not.toHaveBeenCalled();
});

it('aborts a switch when the universe slug changes while waiting for the parent lock', async () => {
  jest.mocked(prisma.$queryRaw).mockResolvedValueOnce([]);
  expect((await save({ mapUrl })).status).toBe(409);
  expect(prisma.room.update).toHaveBeenCalledTimes(1);
  expect(prisma.$queryRaw).toHaveBeenCalledWith(expect.anything(), room.worldId, 'w', 'u');
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['../other', 'a/b', 'a?b', 'a#b', '%2e%2e'])('rejects an ambiguous room segment %s before storage', async slug => {
  expect((await save({ slug, mapUrl })).status).toBe(400);
  expect(fetch).not.toHaveBeenCalled();
  expect(prisma.room.update).not.toHaveBeenCalled();
});

it('refuses to adopt an occupied address on a slug change', async () => {
  // Nobody has opened this room, so only the address asked for has a file.
  jest.mocked(fetch).mockImplementation(async (url) => {
    // Map storage saves waiting edits before a move.
    if (String(url).endsWith('/move')) return new Response('Source does not exist!', { status: 404 });
    return elsewhere(url) || String(url).includes('/u/w/r/') ? notThere() : Response.json({ mapUrl });
  });
  (prisma.room.findUnique as jest.Mock).mockResolvedValueOnce(room).mockResolvedValueOnce(null);
  expect((await save({ slug: 'vacated' })).status).toBe(409);
  expect(fetch).toHaveBeenCalledWith(canonical.replace('/r/', '/vacated/'), expect.objectContaining({ method: 'HEAD' }));
  expect(prisma.room.update).toHaveBeenCalledWith(expect.objectContaining({
    data: { slug: 'vacated', wamUrl: null },
  }));
});

it('refuses a combined address and map change before writing the room or file', async () => {
  (prisma.room.findUnique as jest.Mock).mockResolvedValueOnce(room).mockResolvedValueOnce(null);
  const response = await save({ slug: 'new-room', mapUrl });
  expect(response.status).toBe(409);
  expect((await response.json()).error).toContain('separately');
  expect(prisma.room.update).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('never returns an obsolete address if the room identity guard fails', async () => {
  delete process.env.DEFAULT_DOMAIN;
  jest.mocked(fetch).mockResolvedValueOnce(Response.json({ maps: {} })).mockResolvedValueOnce(new Response(null, { headers: { 'x-powered-by': 'Express' }, status: 404 }));
  (prisma.room.update as jest.Mock).mockRejectedValueOnce(Object.assign(new Error('Gone'), { code: 'P2025' }));
  const result = await openRoom();
  const data = await result.json();
  expect(data.code).toBe('ROOM_CHANGED');
  expect(data.wamUrl).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each([true, false])('checks the file on a lost PATCH response (applied: %s)', async applied => {
  jest.mocked(fetch).mockImplementation(async (url, init) => {
    if (elsewhere(url)) return notThere();
    if (init?.method === 'PATCH') throw new DOMException('timeout', 'TimeoutError');
    return Response.json({ mapUrl: applied ? mapUrl : room.mapUrl });
  });
  expect((await save({ mapUrl })).status).toBe(applied ? 200 : 503);
  expect(jest.mocked(fetch).mock.calls.map(([, init]) => init?.method)).toEqual([...patched, 'GET']);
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
    Response.json({ maps: {} }) : new Response(null, { headers: { 'x-powered-by': 'Express' }, status: url === oldPath ? 200 : 404 }));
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
    (prisma.room.findUnique as jest.Mock).mockResolvedValueOnce(room).mockResolvedValueOnce(null);
    expect((await save({ mapUrl })).status).toBe(200);
    const last = (prisma.room.update as jest.Mock).mock.calls.at(-1)[0];
    expect(last.where).toMatchObject({ id: room.id, slug: room.slug, worldId: room.worldId, mapUrl: room.mapUrl });
    expect(last.data).toMatchObject({ wamUrl: canonical, mapUrl });
    expect(jest.mocked(fetch).mock.calls.map(([, init]) => init?.method)).toEqual([...patched, 'GET']);
  } finally {
    tx.mockRestore();
  }
});

it('keeps a private switch guarded through a failed commit and repair', async () => {
  jest.spyOn(prisma, '$transaction').mockImplementationOnce(async (run: (db: typeof prisma) => Promise<unknown>) => {
    await run(prisma);
    throw new Error('Commit failed');
  });
  const initial = { ...room, wamUrl: canonical };
  (prisma.room.findUnique as jest.Mock).mockResolvedValueOnce(initial).mockResolvedValueOnce(null);
  (prisma.room.update as jest.Mock).mockImplementation(async ({ data }) => ({ ...initial, isPublic: false, ...data }));

  expect((await save({ mapUrl, isPublic: false })).status).toBe(200);
  const [restrict, change, repair] = (prisma.room.update as jest.Mock).mock.calls.map(([request]) => request);
  expect(restrict.where).toMatchObject({ id: room.id, isPublic: true, mapUrl: initial.mapUrl });
  expect(restrict.data).toEqual({ isPublic: false });
  expect(change.where.isPublic).toBe(false);
  expect(repair.where.isPublic).toBe(false);
  expect(repair.data).toEqual({ mapUrl, wamUrl: canonical, templateMapId: null });
  expect(jest.mocked(fetch).mock.calls.map(([, init]) => init?.method)).toEqual([...patched, 'GET']);
});

it.each(['committed', 'metadata changed', 'newer map'])('confirms a lost database reply when %s', async outcome => {
  const tx = jest.spyOn(prisma, '$transaction').mockImplementationOnce(async (run: (db: typeof prisma) => Promise<unknown>) => {
    await run(prisma);
    throw new Error('Unknown commit');
  });
  try {
    const selected = { ...room, mapUrl, wamUrl: canonical, templateMapId: null };
    (prisma.room.findUnique as jest.Mock).mockResolvedValueOnce({ ...room, wamUrl: canonical })
      .mockResolvedValueOnce(outcome === 'committed' ? selected : null);
    (prisma.room.update as jest.Mock).mockResolvedValueOnce(selected).mockImplementationOnce(async ({ data }) => {
      if (outcome === 'newer map') throw Object.assign(new Error('Stale'), { code: 'P2025' });
      return { ...selected, name: 'Concurrent name', ...data };
    });
    const response = await save({ mapUrl, name: room.name });
    const result = await response.json();
    expect(response.status).toBe(outcome === 'committed' ? 200 : 409);
    if (outcome === 'committed') {
      expect(result).toEqual(selected);
      expect(prisma.room.update).toHaveBeenCalledTimes(1);
    } else {
      const repair = (prisma.room.update as jest.Mock).mock.calls[1][0];
      expect(repair.where).not.toHaveProperty('updatedAt');
      expect(repair.data).toEqual({ mapUrl, wamUrl: canonical, templateMapId: null });
      expect(result.error).toContain(outcome === 'newer map' ? 'Storage accepted' : 'other room details');
    }
    expect(jest.mocked(fetch).mock.calls.map(([, init]) => init?.method)).toEqual(
      outcome === 'metadata changed' ? [...patched, 'GET'] : patched);

  } finally {
    tx.mockRestore();
  }
});

it.each([200, 503])('rolls back delayed recovery on a conflicting or indeterminate readback (HTTP %i)', async status => {
  const commit = jest.fn();
  const tx = jest.spyOn(prisma, '$transaction')
    .mockImplementationOnce(async (run: (db: typeof prisma) => Promise<unknown>) => {
      await run(prisma);
      throw new Error('Commit failed');
    })
    .mockImplementationOnce(async (run: (db: typeof prisma) => Promise<unknown>) => {
      const saved = await run(prisma);
      commit();
      return saved;
    });
  try {
    (prisma.room.findUnique as jest.Mock).mockResolvedValueOnce(room).mockResolvedValueOnce(null);
    jest.mocked(fetch).mockImplementation(async (url, init) => elsewhere(url) ? notThere() :
      Response.json({ mapUrl: room.mapUrl }, { status: init?.method === 'GET' ? status : 200 }));
    const response = await save({ mapUrl });
    expect(response.status).toBe(status === 200 ? 409 : 503);
    expect((await response.json()).error).toContain(status === 200 ? 'changed during recovery' : 'could not be confirmed');
    expect(commit).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenLastCalledWith(expect.stringContaining(canonical + '?_wamCheck='), expect.objectContaining({ method: 'GET' }));
    expect(jest.mocked(fetch).mock.calls.map(([, init]) => init?.method)).toEqual([...patched, 'GET']);
  } finally {
    tx.mockRestore();
  }
});
