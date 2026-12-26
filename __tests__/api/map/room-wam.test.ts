import { NextRequest } from 'next/server';
import { GET as visit } from '@/app/api/map/route';
import { GET as details, PATCH } from '@/app/api/admin/rooms/[id]/route';
import { prisma } from '@/lib/db';
import { createWamFile, patchWamMapUrl } from '@/lib/map-storage';

jest.mock('@/lib/db', () => ({
  prisma: {
    room: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), count: jest.fn() },
    roomTemplateMap: { findUnique: jest.fn() },
    favorite: { count: async () => 0 },
    $queryRaw: jest.fn(async () => [{ id: 'world' }]),
    $executeRaw: jest.fn(),
    $transaction: jest.fn((run: (db: unknown) => Promise<unknown>) => run(prisma)),
  },
}));
jest.mock('@/lib/auth', () => ({ requireAuth: jest.fn() }));
jest.mock('@/lib/oidc', () => ({ validateAccessToken: jest.fn() }));
jest.mock('@/lib/bot-privacy', () => ({}));
jest.mock('@/lib/access-scope', () => ({ getViewer: async () => ({ kind: 'admin-token' }) }));

const play = 'https://play.example.test';
const storage = 'https://map-storage.example.test';
const path = 'play.example.test/u/w/r/map.wam';
const wamUrl = storage + '/' + path;
const mapUrl = play + '/one.tmj';
const replacement = play + '/two.tmj';
const template = 'e9d2a257-6899-42c6-943d-f14c197f6b05';
const room = {
  id: 'room', worldId: 'world', slug: 'r', name: 'Room', isPublic: true, mapUrl, wamUrl: null,
  world: { slug: 'w', isPublic: true, universe: { slug: 'u', isPublic: true } },
};
const furnished = JSON.stringify({
  mapUrl, entities: { chair: { x: 12 } }, areas: [{ name: 'Exit', properties: [{ type: 'exit' }] }],
  vendor: { extra: true },
}, null, 2);
const params = { params: Promise.resolve({ id: room.id }) };
const address = play + '/api/admin/rooms/room';
const repair = {
  where: {
    id: room.id, worldId: room.worldId, slug: room.slug,
    world: { slug: 'w', universe: { slug: 'u' } }, OR: [{ wamUrl: null }, { wamUrl }],
  },
  data: { wamUrl },
};

function save(body: object) {
  return PATCH(new NextRequest(address, {
    method: 'PATCH', headers: { authorization: 'Bearer ' + process.env.ADMIN_API_TOKEN },
    body: JSON.stringify(body),
  }), params);
}

async function openRoom() {
  const response = await visit(new NextRequest(play + '/api/map?playUri=' + encodeURIComponent(play + '/@/u/w/r')));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ wamUrl, editable: true });
}

describe('room WAM storage requests', () => {
  let bytes: string | undefined;
  let head: () => Response;
  let writes: RequestInit[];
  let cache: Response;
  let patchStatus: number;
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.PUBLIC_MAP_STORAGE_URL = storage;
    process.env.PLAY_URL = play;
    process.env.DEFAULT_DOMAIN = 'play.example.test';
    process.env.MAP_STORAGE_API_TOKEN = 'storage-test';
    (prisma.room.findUnique as jest.Mock).mockResolvedValue(room);
    (prisma.room.findFirst as jest.Mock).mockResolvedValue(room);
    (prisma.room.update as jest.Mock).mockReset().mockImplementation(async ({ data }) => ({ ...room, ...data }));
    (prisma.roomTemplateMap.findUnique as jest.Mock).mockResolvedValue({ mapUrl, isActive: true });
    bytes = furnished;
    head = () => new Response(null, { headers: { 'x-powered-by': 'Express' }, status: bytes ? 200 : 404 });
    cache = Response.json({ maps: {} });
    patchStatus = 200;
    writes = [];
    jest.spyOn(global, 'fetch').mockImplementation(async (url, init = {}) => {
      if (url === storage + '/maps') return cache.clone();
      // Nothing here was left aside by a move.
      if (String(url).includes('.left-')) return new Response(null, { status: 404, headers: { 'x-powered-by': 'Express' } });
      if (init.method === 'HEAD') return head();
      if (init.method === 'GET') return new Response(bytes, { headers: { 'x-powered-by': 'Express' }, status: bytes ? 200 : 404 });
      writes.push(init);
      if (init.method === 'PUT') {
        if (new Headers(init.headers).get('If-None-Match') === '*' && bytes) return new Response(null, { status: 412 });
        bytes = String(init.body);
      } else if (init.method === 'PATCH' && patchStatus === 200 && bytes) {
        const [operation] = JSON.parse(String(init.body));
        bytes = JSON.stringify({ ...JSON.parse(bytes), mapUrl: operation.value });
      }
      return new Response(null, { status: patchStatus });
    });
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([{}, { mapUrl, templateMapId: null }, { templateMapId: template }])(
    'preserves the exact bytes on a details save with %j', async (selection) => {
      if (selection.templateMapId) (prisma.room.findUnique as jest.Mock).mockResolvedValue({ ...room, ...selection });
      expect((await save({ description: 'new', ...selection })).status).toBe(200);
      expect(prisma.room.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ description: 'new' }) }));
      expect(writes).toEqual([]);
      expect(bytes).toBe(furnished);
    }
  );

  it('repairs a missing historical link on details reload without writing any file', async () => {
    const missing = wamUrl.replace('/play.', '/retired.');
    (prisma.room.findUnique as jest.Mock).mockResolvedValue({ ...room, wamUrl: missing });
    jest.mocked(fetch).mockResolvedValueOnce(new Response(null, { headers: { 'x-powered-by': 'Express' }, status: 404 }));
    const response = await details(new NextRequest(address), params);
    expect((await response.json()).wamUrl).toBe(wamUrl);
    expect(fetch).toHaveBeenCalledWith(missing, expect.objectContaining({ method: 'HEAD' }));
    expect(fetch).toHaveBeenCalledWith(wamUrl, expect.objectContaining({ method: 'HEAD' }));
    expect(prisma.room.update).toHaveBeenCalledWith({
      where: {
        id: room.id, worldId: room.worldId, slug: room.slug, mapUrl,
        world: { slug: 'w', universe: { slug: 'u' } }, OR: [{ wamUrl: missing }, { wamUrl }],
      },
      data: { wamUrl },
    });
    expect(writes).toEqual([]);
  });

  it('never creates a file when Save reloads the details page', async () => {
    bytes = undefined;
    expect((await details(new NextRequest(address), params)).status).toBe(200);
    expect(writes).toEqual([]);
  });

  it.each([{ templateMapId: template }, { templateMapId: null, mapUrl }, { mapUrl }])(
    'rejects a stale selection even when %j initially resolved to the current URL', async selection => {
      // Another save switched the map after the read. Emulate Prisma's conditional update.
      (prisma.room.update as jest.Mock).mockImplementationOnce(async ({ where, data }) => {
        if (where.mapUrl !== undefined && where.mapUrl !== replacement) {
          throw Object.assign(new Error('Room changed'), { code: 'P2025' });
        }
        return { ...room, mapUrl: replacement, ...data };
      });
      expect((await save(selection)).status).toBe(409);
      expect(prisma.room.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: room.id, slug: room.slug, mapUrl },
      }));
      expect(writes).toEqual([]);
    }
  );

  it('lets a metadata-only edit proceed independently of a map switch', async () => {
    expect((await save({ description: 'new' })).status).toBe(200);
    expect(prisma.room.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: room.id }, data: { description: 'new' },
    }));
  });

  it.each([{ mapUrl: replacement }, { templateMapId: template }])('patches just the new map link for %j', async (selection) => {
    (prisma.roomTemplateMap.findUnique as jest.Mock).mockResolvedValue({ mapUrl: replacement, isActive: true });
    expect((await save(selection)).status).toBe(200);
    expect(writes).toHaveLength(1);
    expect(writes[0].method).toBe('PATCH');
    expect(JSON.parse(String(writes[0].body))).toEqual([{ op: 'replace', path: '/mapUrl', value: replacement }]);
    expect(JSON.parse(bytes!)).toEqual({ ...JSON.parse(furnished), mapUrl: replacement });
    expect(fetch).toHaveBeenCalledWith(wamUrl, expect.objectContaining({ method: 'PATCH' }));
  });

  it('leaves creation to the first visit if a changed map has no file yet', async () => {
    bytes = undefined;
    expect((await save({ mapUrl: replacement })).status).toBe(200);
    expect(writes).toEqual([]);
  });

  it('reports a failed map switch and never retries it with PUT', async () => {
    patchStatus = 503;
    expect((await save({ mapUrl: replacement })).status).toBe(503);
    expect(writes.map(w => w.method)).toEqual(['PATCH']);
    expect(bytes).toBe(furnished);
  });

  it.each([500, 502, 503, 401, 403, 302, 'timeout', 'throw'])('keeps the address without writing on HEAD %s', async status => {
    head = () => {
      if (status === 'timeout') throw new DOMException('Timed out', 'TimeoutError');
      if (typeof status === 'string') throw new Error('offline');
      return new Response(null, { status });
    };
    await openRoom();
    expect(fetch).toHaveBeenCalledWith(wamUrl, expect.objectContaining({
      method: 'HEAD', redirect: 'error', signal: expect.any(AbortSignal),
    }));
    expect(writes).toEqual([]);
    expect(bytes).toBe(furnished);
  });

  it('never creates on a failed list request', async () => {
    cache = new Response(null, { status: 503 });
    bytes = undefined;
    await openRoom();
    expect(writes).toEqual([]);
  });

  it('keeps the fast path on a cache hit', async () => {
    cache = Response.json({ maps: { [path]: { mapUrl } } });
    await openRoom();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(writes).toEqual([]);
  });

  it('does not initialize a successor address if either parent changed during the first visit', async () => {
    bytes = undefined;
    jest.mocked(prisma.$queryRaw).mockResolvedValueOnce([]);
    const result = await visit(new NextRequest(play + '/api/map?playUri=' + encodeURIComponent(play + '/@/u/w/r')));
    expect(result.status).toBe(200);
    expect((await result.json()).code).toBe('ROOM_CHANGED');
    expect(writes).toEqual([]);
  });

  it('refuses to restore an obsolete link when a switch commits during discovery', async () => {
    (prisma.room.update as jest.Mock).mockImplementationOnce(async ({ where }) => {
      if (where.mapUrl === mapUrl && where.OR.every((link: { wamUrl: string | null }) => link.wamUrl !== 'new-file')) {
        throw Object.assign(new Error('Binding changed'), { code: 'P2025' });
      }
      return room;
    });
    // The room is still at this address, so it is not told that the address changed.
    (prisma.room.count as jest.Mock).mockResolvedValueOnce(1);
    const result = await visit(new NextRequest(play + '/api/map?playUri=' + encodeURIComponent(play + '/@/u/w/r')));
    // A successful answer, or the game shows "Connection error" in place of this message.
    expect(result.status).toBe(200);
    expect((await result.json())).toEqual(expect.objectContaining({
      status: 'error', type: 'error', code: 'WAM_NOT_READY', details: 'It was saved while you were opening it.',
    }));
    expect(prisma.room.count).toHaveBeenCalledWith({
      where: { id: room.id, slug: 'r', world: { slug: 'w', universe: { slug: 'u' } } },
    });
    expect(writes).toEqual([]);
  });

  it('creates only after a direct 404 and requires an absent file', async () => {
    bytes = undefined;
    await openRoom();
    expect(fetch).toHaveBeenNthCalledWith(2, wamUrl, expect.objectContaining({ method: 'HEAD' }));
    // Under the lock it first looks for a map an interrupted move left aside.
    expect(fetch).toHaveBeenNthCalledWith(3, `${wamUrl}.left-${room.id}`, expect.objectContaining({ method: 'HEAD' }));
    expect(fetch).toHaveBeenNthCalledWith(4, wamUrl, expect.objectContaining({ method: 'PUT' }));
    expect(new Headers(writes[0].headers).get('If-None-Match')).toBe('*');
    expect(JSON.parse(bytes!)).toMatchObject({ mapUrl, entities: {}, areas: [] });
  });

  it.each([1_000, 8_500, 9_000])('charges %i ms of row lock wait against the create deadline', async waited => {
    bytes = undefined;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(0);
    const timer = jest.spyOn(AbortSignal, 'timeout');
    (prisma.room.update as jest.Mock).mockImplementationOnce(async () => {
      clock.mockReturnValue(waited);
      return { mapUrl };
    });
    const create = createWamFile(prisma, room, storage, path, 'test', play);
    if (waited === 9_000) {
      await expect(create).rejects.toThrow();
      expect(fetch).not.toHaveBeenCalled();
    } else {
      await create;
      expect(timer).toHaveBeenCalledWith(waited === 1_000 ? 5_000 : 500);
      expect(writes.map(write => write.method)).toEqual(['PUT']);
    }
  });

  it('shares the switch deadline across HEAD, PATCH and confirmation of a lost reply', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(15_000);
    const timer = jest.spyOn(AbortSignal, 'timeout');
    jest.mocked(fetch).mockImplementation(async (_url, init) => {
      if (init?.method === 'HEAD') {
        clock.mockReturnValue(16_000);
        return new Response(null, { status: 200 });
      }
      if (init?.method === 'PATCH') {
        clock.mockReturnValue(18_000);
        throw new Error('Lost reply');
      }
      return Response.json({ mapUrl: replacement });
    });
    await expect(patchWamMapUrl(storage, path, replacement, 'test', 19_000)).resolves.toBe(true);
    expect(timer.mock.calls).toEqual([[4_000], [2_000], [1_000]]);
  });

  it('does not start a late PATCH or readback after HEAD used the remaining switch budget', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(18_000);
    head = () => {
      clock.mockReturnValue(19_000);
      return new Response(null, { status: 200 });
    };
    await expect(patchWamMapUrl(storage, path, replacement, 'test', 19_000)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(writes).toEqual([]);
  });

  it('returns false for a missing file and true once a patch succeeds', async () => {
    bytes = undefined;
    await expect(patchWamMapUrl(storage, path, replacement, 'test')).resolves.toBe(false);
    bytes = furnished;
    await expect(patchWamMapUrl(storage, path, replacement, 'test')).resolves.toBe(true);
  });

  it('coalesces simultaneous misses without holding a database connection per visitor', async () => {
    bytes = undefined;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const update = prisma.room.update as jest.Mock;
    update.mockImplementation(async () => {
      await blocked;
      return { mapUrl };
    });
    let misses = 0;
    let ready!: () => void;
    const allChecked = new Promise<void>(resolve => { ready = resolve; });
    head = () => {
      if (++misses === 20) ready();
      return new Response(null, { headers: { 'x-powered-by': 'Express' }, status: 404 });
    };
    const visits = Promise.all(Array.from({ length: 20 }, openRoom));
    await allChecked;
    await new Promise(resolve => setImmediate(resolve));
    release();
    await visits;
    expect(update).toHaveBeenCalledTimes(1);
    expect(writes.map(write => write.method)).toEqual(['PUT']);
  });

  it('retains the address on a failed create and releases the next visit to retry', async () => {
    bytes = undefined;
    const realFetch = jest.mocked(fetch).getMockImplementation()!;
    jest.mocked(fetch).mockImplementation(async (url, init) => {
      if (init?.method === 'PUT') return new Response(null, { status: 503 });
      return realFetch(url, init);
    });
    await openRoom();
    expect(bytes).toBeUndefined();
    jest.mocked(fetch).mockImplementation(realFetch);
    await openRoom();
    expect(JSON.parse(bytes!).mapUrl).toBe(mapUrl);
  });

  it.each([404, 200, 503])('checks again after a rejected create and a second HEAD of %i', async second => {
    bytes = undefined;
    let checks = 0;
    head = () => new Response(null, { headers: { 'x-powered-by': 'Express' }, status: ++checks === 1 ? 404 : second });
    const realFetch = jest.mocked(fetch).getMockImplementation()!;
    jest.mocked(fetch).mockImplementation(async (url, init) => {
      if (init?.method === 'PUT') return new Response(null, { status: 403 });
      return realFetch(url, init);
    });
    const report = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await visit(new NextRequest(play + '/api/map?playUri=' + encodeURIComponent(play + '/@/u/w/r')));
    expect(response.status).toBe(200);
    const data = await response.json();
    // Reported once per room for the life of the process, so only the first refused case sees it.
    if (second === 404) expect(report).toHaveBeenCalledWith(expect.stringContaining('Could not create a room map'), expect.anything());
    if (second === 200) {
      expect(data.wamUrl).toBe(wamUrl);
      expect(prisma.room.update).toHaveBeenNthCalledWith(2, repair);
    } else {
      expect(data.code).toBe('WAM_NOT_READY');
      expect(prisma.room.update).toHaveBeenCalledTimes(1);
    }
    expect(data.mapUrl).toBeUndefined();
    expect(checks).toBe(2);
    expect(jest.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);
  });

  function failCommit() {
    (prisma.$transaction as jest.Mock).mockImplementationOnce(async run => {
      await run(prisma);
      throw new Error('Transaction rolled back at commit');
    });
  }

  it.each([200, 412])('repairs only the room association after rollback following PUT %i', async status => {
    if (status === 200) bytes = undefined;
    head = () => new Response(null, { headers: { 'x-powered-by': 'Express' }, status: 404 });
    failCommit();
    await openRoom();
    expect(prisma.room.update).toHaveBeenNthCalledWith(2, repair);
    expect(writes.map(write => write.method)).toEqual(['PUT']);
    if (status === 412) expect(bytes).toBe(furnished);
  });

  it('propagates a room that moved before its association could be repaired', async () => {
    failCommit();
    const moved = Object.assign(new Error('Room changed'), { code: 'P2025' });
    (prisma.room.update as jest.Mock).mockResolvedValueOnce({ mapUrl }).mockRejectedValueOnce(moved);
    await expect(createWamFile(prisma, room, storage, path, 'test', play)).rejects.toBe(moved);
    expect(bytes).toBe(furnished);
  });

  it('uses a map switch committed while the first visit was checking the file', async () => {
    bytes = undefined;
    head = () => {
      (prisma.room.update as jest.Mock).mockResolvedValueOnce({ mapUrl: replacement });
      return new Response(null, { headers: { 'x-powered-by': 'Express' }, status: 404 });
    };
    await openRoom();
    expect(JSON.parse(bytes!).mapUrl).toBe(replacement);
  });

  it('accepts 412 if another creator has already furnished the room', async () => {
    head = () => new Response(null, { headers: { 'x-powered-by': 'Express' }, status: 404 });
    await openRoom();
    expect(writes.map(w => w.method)).toEqual(['PUT']);
    expect(bytes).toBe(furnished);
    expect(prisma.room.update).toHaveBeenCalledWith(expect.objectContaining({ data: { wamUrl } }));
  });
});
