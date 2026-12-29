import { NextRequest } from 'next/server';
import { GET as visit } from '@/app/api/map/route';
import { DELETE, PATCH } from '@/app/api/admin/rooms/[id]/route';
import { POST as createWorld } from '@/app/api/admin/worlds/route';
import { POST as createUniverse } from '@/app/api/admin/universes/route';
import { prisma } from '@/lib/db';
import { patchWamMapUrl } from '@/lib/map-storage';
import { discoveryBinding, findRoomWam, roomWamAddresses } from '@/lib/room-wam';
import { validateAccessToken } from '@/lib/oidc';
import { unseenRoomsOfAccount } from '@/lib/room-entry';

jest.mock('@/lib/db', () => ({
  prisma: {
    room: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn(), delete: jest.fn(), count: jest.fn(async () => 0) },
    roomTemplateMap: { findUnique: jest.fn() },
    user: { findFirst: jest.fn(async () => ({ id: 'account' })) },
    $queryRaw: jest.fn(async () => [{ id: 'world' }]),
    $executeRaw: jest.fn(),
    $transaction: (run: (db: unknown) => Promise<unknown>) => run(prisma),
  },
}));
jest.mock('@/lib/auth', () => ({ requireAuth: jest.fn() }));
jest.mock('@/lib/oidc', () => ({ validateAccessToken: jest.fn() }));
jest.mock('@/lib/bot-privacy', () => ({ deleteWithBotData: (_what: unknown, run: (db: unknown) => unknown) => run(jest.requireMock('@/lib/db').prisma) }));
jest.mock('@/lib/access-scope', () => ({}));
// Who may go into a private room is its own file's subject; here they may, unless a test says not
jest.mock('@/lib/room-entry', () => ({ unseenRoomsOfAccount: jest.fn(async () => new Set()) }));

const play = 'https://play.example.test';
const storage = 'https://storage.example.test';
const mapUrl = play + '/one.tmj';
const at = (slug: string, host = 'play.example.test') => `${host}/u/w/${slug}/map.wam`;
const blank = () => ({ mapUrl, areas: [] as unknown[], entities: {}, vendor: {} as Record<string, unknown> });
const furnished = () => ({ ...blank(), areas: [{ name: 'Exit' }] });
const aside = (slug: string) => `${at(slug)}.left-room`;
const missing = () => new Response(null, { status: 404, headers: { 'x-powered-by': 'Express' } });

let files: Map<string, ReturnType<typeof blank>>;
let writes: string[];
let room: Record<string, unknown>;

/** A small map-storage: the files by key, with the endpoints Orbit uses. */
function fakeStorage() {
  jest.spyOn(global, 'fetch').mockImplementation(async (input, init = {}) => {
    const url = new URL(String(input));
    const key = url.pathname.slice(1);
    if (key === 'maps') return Response.json({ maps: Object.fromEntries([...files.keys()].map(path => [path, {}])) });
    if (key === 'move') {
      const { source, destination } = JSON.parse(String(init.body));
      // As map-storage answers since it saves waiting edits before a move.
      if (!files.has(source)) return new Response('Source does not exist!', { status: 404 });
      if (files.has(destination)) return new Response('Destination already exist!', { status: 409 });
      files.set(destination, files.get(source)!);
      files.delete(source);
      writes.push(`MOVE ${source} ${destination}`);
      return new Response(null);
    }
    // map-storage looks a file that is not a .wam up by the decoded path.
    const file = files.get(key.endsWith('.wam') ? key : decodeURIComponent(key.replace(/\+/g, ' ')));
    if (init.method === 'PUT') {
      writes.push(`PUT ${key}`);
      files.set(key, JSON.parse(String(init.body)));
      return new Response(null);
    }
    if (!file) return missing();
    if (init.method === 'HEAD') return new Response(null);
    if (init.method === 'PATCH') {
      const [{ path, value }] = JSON.parse(String(init.body));
      writes.push(`PATCH ${key} ${path}`);
      if (path === '/mapUrl') file.mapUrl = value;
      else file.vendor.orbit = value;
      return new Response(null);
    }
    return Response.json(file);
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.replaceProperty(process, 'env', {
    ...process.env, PUBLIC_MAP_STORAGE_URL: storage, MAP_STORAGE_API_TOKEN: 'test',
    PLAY_URL: play, DEFAULT_DOMAIN: 'play.example.test',
  });
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  files = new Map();
  writes = [];
  room = {
    id: 'room', worldId: 'world', slug: 'r', name: 'Room', isPublic: true, mapUrl, wamUrl: null,
    world: { slug: 'w', isPublic: true, universe: { slug: 'u', isPublic: true } },
  };
  (prisma.room.findFirst as jest.Mock).mockImplementation(async () => ({ ...room }));
  (prisma.room.findUnique as jest.Mock).mockImplementation(async ({ where }) => (where.id ? { ...room } : null));
  (prisma.room.update as jest.Mock).mockReset().mockImplementation(async ({ data }) => Object.assign(room, data));
  (prisma.room.delete as jest.Mock).mockReset().mockImplementation(async () => ({ ...room }));
  // A write is undone when its transaction throws, as in the database.
  jest.spyOn(prisma, '$transaction').mockImplementation((async (run: (db: unknown) => Promise<unknown>) => {
    const before = { ...room };
    return run(prisma).catch((error: unknown) => {
      room = before;
      throw error;
    });
  }) as never);
  fakeStorage();
});
afterEach(() => jest.restoreAllMocks());

const admin = () => ({ authorization: 'Bearer ' + process.env.ADMIN_API_TOKEN });
const params = () => ({ params: Promise.resolve({ id: 'room' }) });
const save = (body: object) => PATCH(new NextRequest(play + '/api/admin/rooms/room', {
  method: 'PATCH', headers: admin(), body: JSON.stringify(body),
}), params());
const open = (query = '') => visit(new NextRequest(`${play}/api/map?playUri=${play}/@/u/w/${room.slug}${query}`));

describe('a 404 counts only when map-storage gave it', () => {
  it('does not report a map switch as done while a proxy answers for map-storage', async () => {
    jest.mocked(fetch).mockImplementation(async () => new Response('404 page not found', { status: 404 }));
    await expect(patchWamMapUrl(storage, at('r'), mapUrl, 'test')).rejects.toThrow('did not come from map-storage');
    expect((await save({ mapUrl: play + '/two.tmj' })).status).toBe(503);
  });

  it('asks map-storage to identify itself when the header is stripped on the way', async () => {
    jest.mocked(fetch).mockImplementation(async url =>
      String(url).endsWith('/ping') ? new Response('pong') : new Response(null, { status: 404 }));
    await expect(patchWamMapUrl(storage, at('r'), mapUrl, 'test')).resolves.toBe(false);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

describe('choosing the current map again', () => {
  it('switches a file that an earlier switch never reached', async () => {
    files.set(at('r'), { ...furnished(), mapUrl: play + '/old.tmj' });
    expect((await save({ mapUrl })).status).toBe(200);
    expect(writes).toEqual([`PATCH ${at('r')} /mapUrl`]);
    expect(files.get(at('r'))).toMatchObject({ mapUrl, areas: [{ name: 'Exit' }] });
  });

  it('says so when the file cannot be checked', async () => {
    jest.mocked(fetch).mockImplementation(async () => new Response(null, { status: 503 }));
    expect((await save({ mapUrl })).status).toBe(503);
    expect(prisma.room.update).not.toHaveBeenCalled();
  });
});

describe('switching a room with a file under two host names', () => {
  const second = 'other.example.test';
  beforeEach(() => {
    process.env.DEFAULT_DOMAIN = second;
    files.set(at('r'), { ...blank(), mapUrl });
    files.set(at('r', second), { ...furnished(), mapUrl });
  });

  it('patches the furnished copy that a visit opens, not the first blank one', async () => {
    const next = play + '/two.tmj';
    const response = await save({ mapUrl: next });
    expect(response.status).toBe(200);
    expect(writes).toEqual([`PATCH ${at('r', second)} /mapUrl`]);
    expect((await response.json()).wamUrl).toBe(`${storage}/${at('r', second)}`);
    expect((await (await open()).json()).wamUrl).toBe(`${storage}/${at('r', second)}`);
  });

  it('writes nothing when the copies cannot be compared', async () => {
    const storageFake = jest.mocked(fetch).getMockImplementation()!;
    jest.mocked(fetch).mockImplementation(async (url, init) =>
      String(url).includes(`/${second}/`) ? new Response(null, { status: 503 }) : storageFake(url, init));
    expect((await save({ mapUrl: play + '/two.tmj' })).status).toBe(503);
    expect(writes).toEqual([]);
  });
});

describe('room addresses', () => {
  it('refuses a new address for a room with something built in it, and still takes a new name', async () => {
    files.set(at('r'), furnished());
    const response = await save({ slug: 'typo' });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      code: 'ADDRESS_BUILT',
      error: "This room already has areas or objects, so its address can't change. You can still change its name.",
    });
    expect(room.slug).toBe('r');
    expect(writes).toEqual([]);
    expect((await save({ slug: 'r', name: 'Renamed' })).status).toBe(200);
    expect(room.name).toBe('Renamed');
  });

  it.each([
    ['nothing built', blank()],
    ['only the trace of an edit since undone', { ...blank(), lastCommandId: 'edit' }],
  ])('takes a new address for a room with %s, and sets the empty file aside', async (_name, file) => {
    files.set(at('r'), file);
    expect((await save({ slug: 'typo' })).status).toBe(200);
    expect(room.slug).toBe('typo');
    expect([...files.keys()]).toEqual([aside('r')]);
  });

  it('looks at a file a visit bound to the room after the page was read', async () => {
    const bound = 'old.example.test';
    files.set(at('r', bound), furnished());
    (prisma.room.findUnique as jest.Mock).mockImplementation(async ({ where, select }) => {
      if (select?.wamUrl) return { wamUrl: `${storage}/${at('r', bound)}` };
      return where.id ? { ...room } : null;
    });
    expect((await save({ slug: 'typo' })).status).toBe(409);
    expect(room.slug).toBe('r');
  });

  it('keeps the address when something was saved while the empty file was being set aside', async () => {
    files.set(at('r'), blank());
    const storageFake = jest.mocked(fetch).getMockImplementation()!;
    jest.mocked(fetch).mockImplementation(async (url, init) => {
      // map-storage puts the edits still waiting into the file before it moves it.
      const { source } = String(url).endsWith('/move') ? JSON.parse(String(init!.body)) : { source: '' };
      if (source === at('r')) files.set(source, furnished());
      return storageFake(url, init);
    });
    const response = await save({ slug: 'typo' });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain('already has areas or objects');
    expect(room.slug).toBe('r');
    expect([...files.keys()]).toEqual([at('r')]);
    expect(files.get(at('r'))).toMatchObject({ areas: [{ name: 'Exit' }] });
  });

  it.each([
    ['cannot be moved', false],
    ['moves but its reply is lost and the read back fails', true],
  ])('keeps the address and the file when the empty file %s', async (_what, moves) => {
    files.set(at('r'), blank());
    const storageFake = jest.mocked(fetch).getMockImplementation()!;
    jest.mocked(fetch).mockImplementation(async (url, init) => {
      if (String(url).endsWith('/move') && JSON.parse(String(init!.body)).source === at('r')) {
        if (moves) await storageFake(url, init);
        return new Response(null, { status: 503 });
      }
      if (String(url).includes('.left-') && init?.method === 'GET') return new Response(null, { status: 503 });
      return storageFake(url, init);
    });
    expect((await save({ slug: 'typo' })).status).toBe(503);
    expect(room.slug).toBe('r');
    expect([...files.keys()]).toEqual([at('r')]);
  });

  it('reads a set-aside file back for an address with a space or a plus', async () => {
    room.slug = 'my room+1';
    const key = at('my%20room+1');
    files.set(key, blank());
    const storageFake = jest.mocked(fetch).getMockImplementation()!;
    jest.mocked(fetch).mockImplementation(async (url, init) => {
      // Something is saved just before the move, so only a read of the right file can notice it.
      const { source } = String(url).endsWith('/move') ? JSON.parse(String(init!.body)) : { source: '' };
      if (source === key) files.set(key, furnished());
      return storageFake(url, init);
    });
    expect((await save({ slug: 'typo' })).status).toBe(409);
    expect([...files.keys()]).toEqual([key]);
  });

  it('keeps blocking the address after a restore failed, and puts the map back on the next try', async () => {
    files.set(at('r'), blank());
    const storageFake = jest.mocked(fetch).getMockImplementation()!;
    let restoring = false;
    jest.mocked(fetch).mockImplementation(async (url, init) => {
      const { source } = String(url).endsWith('/move') ? JSON.parse(String(init!.body)) : { source: '' };
      if (source === at('r')) files.set(source, furnished());
      if (source === aside('r') && !restoring) return new Response(null, { status: 503 });
      return storageFake(url, init);
    });
    expect((await save({ slug: 'typo' })).status).toBe(409);
    expect([...files.keys()]).toEqual([aside('r')]);
    // While it cannot go back, no later rename gets past it.
    expect((await save({ slug: 'typo' })).status).toBe(503);
    expect(room.slug).toBe('r');
    restoring = true;
    expect((await save({ slug: 'typo' })).status).toBe(409);
    expect([...files.keys()]).toEqual([at('r')]);
    expect(room.slug).toBe('r');
  });

  it('puts back a map left aside by a process that stopped, when the room is next opened', async () => {
    files.set(aside('r'), { ...furnished(), mapUrl: play + '/old.tmj' });
    expect((await (await open()).json()).wamUrl).toBe(`${storage}/${at('r')}`);
    expect([...files.keys()]).toEqual([at('r')]);
    expect(files.get(at('r'))).toMatchObject({ mapUrl, areas: [{ name: 'Exit' }] });
    expect(writes).not.toContain(`PUT ${at('r')}`);
  });

  it('puts a map back aside when its current selection cannot be written, so the next visit tries again', async () => {
    files.set(aside('r'), { ...furnished(), mapUrl: play + '/old.tmj' });
    const storageFetch = jest.mocked(fetch).getMockImplementation()!;
    jest.mocked(fetch).mockImplementation(async (input, init) =>
      init?.method === 'PATCH' ? new Response(null, { status: 503 }) : storageFetch(input, init));
    expect(await (await open()).json()).toMatchObject({ code: 'WAM_NOT_READY' });
    expect([...files.keys()]).toEqual([aside('r')]);

    jest.mocked(fetch).mockImplementation(storageFetch);
    expect((await (await open()).json()).wamUrl).toBe(`${storage}/${at('r')}`);
    expect(files.get(at('r'))).toMatchObject({ mapUrl, areas: [{ name: 'Exit' }] });
  });

  it('never makes an empty map over one that cannot be put back', async () => {
    // Its own address: a failed visit is reported once per room.
    room.slug = 'stuck';
    files.set(aside('stuck'), furnished());
    const storageFake = jest.mocked(fetch).getMockImplementation()!;
    jest.mocked(fetch).mockImplementation(async (url, init) =>
      String(url).endsWith('/move') ? new Response(null, { status: 503 }) : storageFake(url, init));
    await open();
    expect([...files.keys()]).toEqual([aside('stuck')]);
    expect(writes).toEqual([]);
  });

  it('leaves a newer map in place and keeps the address while an older one is still aside', async () => {
    files.set(at('r'), blank());
    files.set(aside('r'), furnished());
    expect((await save({ slug: 'typo' })).status).toBe(409);
    expect(files.get(aside('r'))).toMatchObject({ areas: [{ name: 'Exit' }] });
    expect(files.get(at('r'))).toMatchObject({ areas: [] });
  });

  it('moves again over an empty map that an earlier move left aside', async () => {
    files.set(at('r'), blank());
    files.set(aside('r'), blank());
    expect((await save({ slug: 'typo' })).status).toBe(200);
    expect(files.has(at('r'))).toBe(false);
    expect([...files.keys()].sort()).toEqual([aside('r'), expect.stringContaining(`${aside('r')}.`)]);
  });

  it('moves nothing while map-storage does not save waiting edits before a move', async () => {
    files.set(at('r'), blank());
    const storageFake = jest.mocked(fetch).getMockImplementation()!;
    // The older version on S3 reports a move of nothing as done.
    jest.mocked(fetch).mockImplementation(async (url, init) =>
      String(url).endsWith('/move') ? new Response(null) : storageFake(url, init));
    const response = await save({ slug: 'typo' });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject(
      { code: 'ADDRESS_BUILT', error: expect.stringContaining('can\u2019t be changed right now. Nothing was changed.') });
    expect(room.slug).toBe('r');
    expect([...files.keys()]).toEqual([at('r')]);
  });

  it('keeps the address when what is built cannot be read', async () => {
    jest.mocked(fetch).mockRejectedValue(new Error('down'));
    expect((await save({ slug: 'typo' })).status).toBe(503);
    expect(room.slug).toBe('r');
  });

  it('lets a room renamed before return to its address, with its areas and its current map', async () => {
    // Renamed while that was still allowed: its built file stayed behind, marked as its own.
    files.set(at('r'), { ...furnished(), vendor: { orbit: { roomId: 'room', worldId: 'world' } } });
    room.slug = 'typo';
    room.mapUrl = play + '/two.tmj';
    expect((await save({ slug: 'r' })).status).toBe(200);
    expect(files.get(at('r'))).toMatchObject({ mapUrl: play + '/two.tmj', areas: [{ name: 'Exit' }] });
  });

  it('lets an address that map storage cannot hold be corrected', async () => {
    room.slug = 'old..name';
    expect((await save({ slug: 'fixed' })).status).toBe(200);
    expect(room.slug).toBe('fixed');
    expect(writes).toEqual([]);
  });

  it('keeps the address from every other room', async () => {
    files.set(at('taken'), { ...furnished(), vendor: { orbit: { roomId: 'other', worldId: 'world' } } });
    expect((await save({ slug: 'taken' })).status).toBe(409);
    expect(writes).toEqual([]);
  });

  it('frees the address of a deleted room without removing its file', async () => {
    files.set(at('r'), furnished());
    const response = await DELETE(new NextRequest(play + '/api/admin/rooms/room', {
      method: 'DELETE', headers: admin(),
    }), params());
    expect(response.status).toBe(200);
    expect(files.has(at('r'))).toBe(false);
    expect(files.get(at('r') + '.deleted-room')).toMatchObject({ areas: [{ name: 'Exit' }] });
  });

  const remove = () => DELETE(new NextRequest(play + '/api/admin/rooms/room', {
    method: 'DELETE', headers: admin(),
  }), params());

  it('moves aside a file stored under its encoded name', async () => {
    room.slug = 'my room é';
    const stored = at('my%20room%20%C3%A9');
    files.set(stored, furnished());
    expect((await remove()).status).toBe(200);
    expect([...files.keys()]).toEqual([stored + '.deleted-room']);
  });

  it('moves the file at the address the room had when it was deleted, not when the request began', async () => {
    files.set(at('r'), { ...furnished(), vendor: { orbit: 'another room now' } });
    files.set(at('renamed'), furnished());
    (prisma.room.delete as jest.Mock).mockResolvedValue({ ...room, slug: 'renamed' });
    await remove();
    expect([...files.keys()].sort()).toEqual([at('r'), at('renamed') + '.deleted-room']);
  });

  it('leaves the file when another room has taken the address since the delete', async () => {
    files.set(at('r'), furnished());
    (prisma.room.count as jest.Mock).mockResolvedValueOnce(1);
    expect((await remove()).status).toBe(200);
    expect(writes).toEqual([]);
  });

  it('does not report a finished move whose reply was lost', async () => {
    room.slug = 'lost'; // each warning is said once per address
    files.set(at('lost'), furnished());
    const storageFake = jest.mocked(fetch).getMockImplementation()!;
    jest.mocked(fetch).mockImplementation(async (url, init) => {
      const response = await storageFake(url, init);
      if (String(url).endsWith('/move')) throw new DOMException('Timed out', 'TimeoutError');
      return response;
    });
    expect((await remove()).status).toBe(200);
    expect(files.has(at('lost') + '.deleted-room')).toBe(true);
    expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining('could not be moved aside'), expect.anything());
  });

  it('reports a move that left the file where it was', async () => {
    room.slug = 'stuck'; // each warning is said once per address
    files.set(at('stuck'), furnished());
    const storageFake = jest.mocked(fetch).getMockImplementation()!;
    jest.mocked(fetch).mockImplementation(async (url, init) =>
      String(url).endsWith('/move') ? new Response(null, { status: 503 }) : storageFake(url, init));
    await remove();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('could not be moved aside'), expect.anything());
  });

  it('still deletes the room when map-storage is down', async () => {
    jest.mocked(fetch).mockImplementation(async () => new Response(null, { status: 503 }));
    const response = await DELETE(new NextRequest(play + '/api/admin/rooms/room', {
      method: 'DELETE', headers: admin(),
    }), params());
    expect(response.status).toBe(200);
    expect(prisma.room.delete).toHaveBeenCalled();
  });

  it.each([createWorld, createUniverse])('refuses a new parent address that no room file can use', async create => {
    const response = await create(new NextRequest(play + '/api/admin/worlds', {
      method: 'POST', headers: admin(),
      body: JSON.stringify({
        universeId: '02970266-f69e-4f40-b547-9394c94752c2', ownerId: '02970266-f69e-4f40-b547-9394c94752c2',
        slug: 'old..name', name: 'Old',
      }),
    }));
    expect(response.status).toBe(400);
    expect(JSON.stringify(await response.json())).toContain('Invalid address');
  });
});

describe('PLAY_URL and DEFAULT_DOMAIN that differ', () => {
  const stored = storage + '/' + at('r', 'rooms.example.test');
  beforeEach(() => {
    process.env.DEFAULT_DOMAIN = 'rooms.example.test';
    room.wamUrl = stored;
  });

  it('opens the furnished copy, not a blank one that the stored link points at', async () => {
    files.set(at('r', 'rooms.example.test'), blank());
    files.set(at('r'), furnished());
    expect((await (await open()).json()).wamUrl).toBe(storage + '/' + at('r'));
    expect(writes).toEqual([]);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('more than one host name'), expect.anything());
  });

  it('keeps the stored copy when it has something in it', async () => {
    files.set(at('r', 'rooms.example.test'), furnished());
    files.set(at('r'), blank());
    expect((await (await open()).json()).wamUrl).toBe(stored);
  });

  it('keeps a room that was emptied empty, whatever an older copy holds', async () => {
    files.set(at('r', 'rooms.example.test'), { ...blank(), lastCommandId: 'removed-the-last-area' } as never);
    files.set(at('r'), furnished());
    expect((await (await open()).json()).wamUrl).toBe(stored);
    expect(writes).toEqual([]);
  });

  it('reports a map left under a host name that is no longer configured', async () => {
    process.env.DEFAULT_DOMAIN = 'play.example.test';
    room.wamUrl = null;
    files.set(at('r', 'retired.example.test'), furnished());
    await open();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(`another host name. Set DEFAULT_DOMAIN to that host to bring it back. ${at('r', 'retired.example.test')}`),
      expect.anything()
    );
    expect(files.get(at('r', 'retired.example.test'))).toEqual(furnished());
  });

  it('records a fallback only if the room was not saved since it was read', async () => {
    const updatedAt = new Date('2026-12-22T00:00:00Z');
    Object.assign(room, { updatedAt, wamUrl: null });
    process.env.DEFAULT_DOMAIN = 'rooms.example.test';
    files.set(at('r', 'rooms.example.test'), furnished());
    await open();
    expect(prisma.room.update).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ OR: [{ wamUrl: null, updatedAt }, { wamUrl: stored }] }),
    }));
    const addresses = roomWamAddresses(storage, 'play.example.test', 'u', 'w', 'r');
    expect((await findRoomWam(storage, 'test', addresses))?.url).toBe(stored);
    expect(discoveryBinding(room as never, stored, 'u', 'w').OR[0]).not.toHaveProperty('updatedAt');
  });
});

describe('settings Orbit checks by itself', () => {
  it('uses a PLAY_URL given without a scheme as https, and says so', async () => {
    process.env.PLAY_URL = 'play.example.test';
    const details = await (await open()).json();
    expect(details.wamUrl).toBe(storage + '/' + at('r'));
    expect(files.has(at('r'))).toBe(true);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('no http or https scheme'), expect.anything());
  });

  it('reports a map-storage address that redirects', async () => {
    jest.mocked(fetch).mockRejectedValue(new TypeError('fetch failed', { cause: new Error('unexpected redirect') }));
    expect((await open()).status).toBe(200);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('does not redirect'),
      expect.objectContaining({ cause: 'Error: unexpected redirect' })
    );
  });
});

describe('a room made private during its first visit', () => {
  beforeEach(() => {
    // The switch commits after the visit has read the room and before it writes the file.
    (prisma.room.update as jest.Mock).mockImplementation(async ({ data }) => Object.assign(room, data, { isPublic: false }));
  });

  it('gives a guest the sign-in screen, not the new map', async () => {
    const details = await (await open()).json();
    expect(details).toMatchObject({ policy: 'private', authenticationMandatory: true });
    expect(details.wamUrl).toBeUndefined();
  });

  it('tells a signed-in stranger no more than it tells a guest', async () => {
    jest.mocked(validateAccessToken).mockResolvedValue({ sub: 'stranger' } as never);
    jest.mocked(unseenRoomsOfAccount).mockResolvedValueOnce(new Set([String(room.id)]));
    const details = await (await open('&authToken=token')).json();
    expect(details).toMatchObject({ policy: 'private', authenticationMandatory: true });
    expect(details.wamUrl).toBeUndefined();
  });

  it('gives a signed-in member the private policy', async () => {
    jest.mocked(validateAccessToken).mockResolvedValue({ sub: 'member' } as never);
    const details = await (await open('&authToken=token')).json();
    expect(details).toMatchObject({ policy: 'private', authenticationMandatory: true, wamUrl: storage + '/' + at('r') });
  });
});
