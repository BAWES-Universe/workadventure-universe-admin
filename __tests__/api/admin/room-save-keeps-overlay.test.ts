/**
 * Orbit #1109: saving a room's details must not reset what people placed in the map editor (chairs, portals, areas).
 * The editable layer of a room (its WAM file in map-storage) is only touched when the map itself changes, and then only
 * its map link is swapped, never the placed items. Everything here is made-up data against an in-memory map-storage.
 */
import { NextRequest } from 'next/server';
import { fakeMapStorage, STORAGE_URL } from '../../helpers/fake-map-storage';

const mockLock = jest.fn();
const mockHeldLocks = new Set<string>();
jest.mock('@/lib/db', () => ({
  prisma: {
    room: { findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn(), create: jest.fn() },
    world: { findUnique: jest.fn() },
    roomTemplateMap: { findUnique: jest.fn() },
    worldMember: { findFirst: jest.fn() },
    // The per-room create lock, behaving like pg_try_advisory_xact_lock: a second request for the same key is told
    // "not locked" at once while the first transaction is still open; the lock is freed when that transaction ends.
    // (The unit-test database has no real lock to take.)
    $transaction: jest.fn(async (work: (tx: unknown) => Promise<unknown>) => {
      const mine: string[] = [];
      const tx = {
        $queryRaw: async (_strings: unknown, key: string) => {
          mockLock(key);
          if (mockHeldLocks.has(key)) return [{ locked: false }];
          mockHeldLocks.add(key);
          mine.push(key);
          return [{ locked: true }];
        },
      };
      try {
        return await work(tx);
      } finally {
        mine.forEach((key) => mockHeldLocks.delete(key));
      }
    }),
  },
}));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));

import { prisma } from '@/lib/db';
import { PATCH } from '@/app/api/admin/rooms/[id]/route';
import { POST as createRoom } from '@/app/api/admin/rooms/route';
import { ensureWamFile } from '@/lib/map-storage';

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;

const OLD_MAP = 'https://maps.example.test/lounge.tmj';
const NEW_MAP = 'https://maps.example.test/garden.tmj';
const TEMPLATE_ID = '5d1c2d4e-3b0a-4f0e-9a43-0c3a1b8f2e71';
const WAM_PATH = 'play.example.test/acme/main/lounge/map.wam';
const RENAMED_WAM_PATH = 'play.example.test/acme/main/lounge-two/map.wam';

/** A room overlay somebody has already furnished in the editor. */
const furnished = (mapUrl = OLD_MAP) => ({
  version: '2.0.0',
  mapUrl,
  entities: { 'chair-1': { x: 10, y: 20, prefabRef: { collectionName: 'FurnitureCollection', id: 'chair' } } },
  areas: [{ id: 'zone-1', name: 'Quiet corner', x: 0, y: 0, width: 64, height: 64, properties: [] }],
  entityCollections: [{ url: 'https://play.example.test/collections/FurnitureCollection.json', type: 'file' }],
  metadata: {},
});

/** A stored overlay without the small "copied from" tag a rename leaves in its free-form `vendor` field. */
const untagged = (wam: Record<string, unknown> | undefined) => (wam ? { ...wam, vendor: undefined } : wam);

const roomRow = (over: Record<string, unknown> = {}) => ({
  id: 'room-1',
  slug: 'lounge',
  name: 'Lounge',
  description: 'A place to sit',
  mapUrl: OLD_MAP,
  templateMapId: null,
  isPublic: true,
  worldId: 'world-1',
  wamUrl: `${STORAGE_URL}/${WAM_PATH}`,
  world: { id: 'world-1', slug: 'main', universe: { id: 'uni-1', slug: 'acme', name: 'Acme', ownerId: 'owner-1' } },
  templateMap: null,
  ...over,
});

const save = (body: Record<string, unknown>) =>
  PATCH(
    new NextRequest('http://localhost:3333/api/admin/rooms/room-1', {
      method: 'PATCH',
      headers: { Authorization: 'Bearer test-admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: 'room-1' }) },
  );

let storage: ReturnType<typeof fakeMapStorage>;
let existing: ReturnType<typeof roomRow>;
let lastSaved: ReturnType<typeof roomRow> | undefined;
const realFetch = global.fetch;

beforeEach(() => {
  process.env.ADMIN_API_TOKEN = 'test-admin-token';
  process.env.PUBLIC_MAP_STORAGE_URL = STORAGE_URL;
  process.env.MAP_STORAGE_API_TOKEN = 'storage-token';
  process.env.PLAY_URL = 'https://play.example.test';
  process.env.DEFAULT_DOMAIN = 'play.example.test';

  storage = fakeMapStorage({ [WAM_PATH]: furnished() });
  global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
  jest.spyOn(console, 'log').mockImplementation(() => undefined);

  existing = roomRow();
  // The room by id is the existing row; a lookup by (world, slug) finds no other room, so a rename is allowed.
  lastSaved = undefined;
  db.room.findUnique
    .mockReset()
    .mockImplementation(async ({ where, select }: { where: { id?: string }; select?: { mapUrl?: boolean } }) => {
      if (!where.id) return null;
      // A look at the map link alone (just before the file is synchronised) sees the latest saved row.
      return select?.mapUrl ? { mapUrl: (lastSaved ?? existing).mapUrl, slug: (lastSaved ?? existing).slug } : existing;
    });
  // The saved row is the existing row with the sent changes applied, as the database would return it.
  db.room.update.mockReset().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
    lastSaved = { ...existing, ...data } as typeof existing;
    return lastSaved;
  });
  db.room.updateMany.mockReset().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
    lastSaved = { ...(lastSaved ?? existing), ...data } as typeof existing;
    return { count: 1 };
  });
  db.world.findUnique.mockReset().mockResolvedValue({ id: 'world-1', slug: 'main', universe: { id: 'uni-1', slug: 'acme', ownerId: 'owner-1' } });
  db.room.create.mockReset().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ ...existing, ...data, id: 'room-2' }));
  db.roomTemplateMap.findUnique.mockReset();
  db.worldMember.findFirst.mockReset();
  mockLock.mockReset();
  mockHeldLocks.clear();
});
afterEach(() => {
  global.fetch = realFetch;
  jest.restoreAllMocks();
});

describe('saving room details keeps the editor items (Orbit #1109)', () => {
  it('a description-only save on a map-link room writes nothing to map-storage', async () => {
    const response = await save({ name: 'Lounge', description: 'Now with a new description', mapUrl: OLD_MAP });
    expect(response.status).toBe(200);
    expect(storage.writes()).toEqual([]);
    expect(storage.read(WAM_PATH)).toEqual(furnished());
    expect(mockLock).not.toHaveBeenCalled(); // no lock, no database work, when there is nothing to write
  });

  it('a save that sends the template of a template room and its unchanged map writes nothing', async () => {
    existing = roomRow({ templateMapId: TEMPLATE_ID });
    db.roomTemplateMap.findUnique.mockResolvedValue({ id: TEMPLATE_ID, isActive: true, mapUrl: OLD_MAP });
    const response = await save({ description: 'Template room, new words', templateMapId: TEMPLATE_ID });
    expect(response.status).toBe(200);
    expect(storage.writes()).toEqual([]);
    expect(storage.read(WAM_PATH)).toEqual(furnished());
  });

  it('saving the same details again and again changes nothing', async () => {
    for (let i = 0; i < 3; i++) {
      const response = await save({ name: 'Lounge', description: 'A place to sit', mapUrl: OLD_MAP, isPublic: true });
      expect(response.status).toBe(200);
    }
    expect(storage.writes()).toEqual([]);
    expect(storage.read(WAM_PATH)).toEqual(furnished());
  });

  it('an item an editor places while the save runs is still there afterwards', async () => {
    storage.hooks.beforeRequest = () => undefined; // nothing in storage is asked for: the save never calls it
    const editing = storage.editorEdit.bind(null, WAM_PATH);
    const racing = save({ description: 'Edited at the same moment', mapUrl: OLD_MAP });
    editing((wam) => {
      wam.entities['portal-1'] = { x: 40, y: 8, prefabRef: { collectionName: 'OfficeCollection', id: 'portal' } };
    });
    expect((await racing).status).toBe(200);
    expect(Object.keys(storage.read(WAM_PATH)?.entities ?? {})).toEqual(['chair-1', 'portal-1']);
    expect(storage.writes()).toEqual([]);
  });
});

describe('changing the map', () => {
  it('swaps only the map link, through the atomic patch, and keeps every placed item and area', async () => {
    const response = await save({ mapUrl: NEW_MAP });
    expect(response.status).toBe(200);
    expect(storage.writes()).toEqual([{ method: 'PATCH', path: WAM_PATH, body: [{ op: 'replace', path: '/mapUrl', value: NEW_MAP }] }]);
    expect(storage.read(WAM_PATH)).toEqual(furnished(NEW_MAP));
  });

  it('an item an editor places right before the swap is kept too (no read-then-overwrite window)', async () => {
    storage.hooks.beforeRequest = (call) => {
      if (call.method === 'PATCH') {
        storage.hooks.beforeRequest = undefined;
        storage.editorEdit(WAM_PATH, (wam) => {
          wam.entities['lamp-1'] = { x: 5, y: 5, prefabRef: { collectionName: 'FurnitureCollection', id: 'lamp' } };
        });
      }
    };
    expect((await save({ mapUrl: NEW_MAP })).status).toBe(200);
    const after = storage.read(WAM_PATH);
    expect(after?.mapUrl).toBe(NEW_MAP);
    expect(Object.keys(after?.entities ?? {})).toEqual(['chair-1', 'lamp-1']);
    expect(after?.areas).toHaveLength(1);
  });

  it('switching to another template swaps the map link and keeps the items', async () => {
    db.roomTemplateMap.findUnique.mockResolvedValue({ id: TEMPLATE_ID, isActive: true, mapUrl: NEW_MAP });
    expect((await save({ templateMapId: TEMPLATE_ID })).status).toBe(200);
    expect(storage.writes().map((call) => call.method)).toEqual(['PATCH']);
    expect(storage.read(WAM_PATH)).toEqual(furnished(NEW_MAP));
  });
});

describe('a swap that did not reach storage', () => {
  it('is finished by the next save of the same map, because the file is asked, not the database', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    let failPatch = true;
    global.fetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (failPatch && (init?.method ?? '').toUpperCase() === 'PATCH') {
        failPatch = false;
        return new Response('boom', { status: 500 });
      }
      return storage.handler(url, init);
    }) as unknown as typeof fetch;

    // First save: the database commits map B, storage refuses the swap, the details are still saved.
    expect((await save({ mapUrl: NEW_MAP })).status).toBe(200);
    expect(storage.read(WAM_PATH)?.mapUrl).toBe(OLD_MAP);

    // Second save of B: the database already says B, but the file still says A, so the swap is retried.
    existing = roomRow({ mapUrl: NEW_MAP });
    expect((await save({ mapUrl: NEW_MAP })).status).toBe(200);
    expect(storage.read(WAM_PATH)).toEqual(furnished(NEW_MAP));

    // Third save: in sync, nothing written.
    storage.calls.length = 0;
    expect((await save({ mapUrl: NEW_MAP, description: 'In sync now' })).status).toBe(200);
    expect(storage.writes()).toEqual([]);
  });
});

describe('rooms that have no overlay yet, and rooms that are renamed', () => {
  it('creates the overlay when none exists, as before', async () => {
    storage = fakeMapStorage();
    global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
    existing = roomRow({ wamUrl: null });
    expect((await save({ mapUrl: NEW_MAP })).status).toBe(200);
    expect(storage.writes().map((call) => call.method)).toEqual(['PUT']);
    expect(storage.read(WAM_PATH)).toMatchObject({ mapUrl: NEW_MAP, entities: {}, areas: [] });
    expect(mockLock).toHaveBeenCalledTimes(1);
  });

  it('renaming the room copies its items to the new place instead of starting empty', async () => {
    expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(200);
    expect(untagged(storage.read(RENAMED_WAM_PATH))).toEqual(furnished());
    expect(mockLock).toHaveBeenCalledTimes(1); // creating the copy happens under the per-room lock
    // The old overlay is never deleted or edited by a rename.
    expect(storage.read(WAM_PATH)).toEqual(furnished());
    expect(storage.writes().every((call) => call.path === RENAMED_WAM_PATH)).toBe(true);
  });

  it('renaming while also changing the map copies the items and points the copy at the new map', async () => {
    expect((await save({ slug: 'lounge-two', mapUrl: NEW_MAP })).status).toBe(200);
    expect(untagged(storage.read(RENAMED_WAM_PATH))).toEqual(furnished(NEW_MAP));
    expect(storage.read(WAM_PATH)).toEqual(furnished());
  });

  it('a different furnished overlay that appears at the new place while the rename runs is kept, and the rename is refused', async () => {
    const theirs = { ...furnished(), entities: { 'table-9': { x: 1, y: 1, prefabRef: { collectionName: 'OfficeCollection', id: 'table' } } } };
    storage.hooks.beforeRequest = (call) => {
      if (call.method === 'HEAD' && call.path === RENAMED_WAM_PATH && !storage.read(RENAMED_WAM_PATH)) storage.seed(RENAMED_WAM_PATH, theirs);
    };
    // A different furnished overlay at the new place: refused, nothing written, theirs stays.
    expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(409);
    expect(db.room.update).not.toHaveBeenCalled();
    expect(storage.writes()).toEqual([]);
    expect(storage.read(RENAMED_WAM_PATH)).toEqual(theirs);
  });

  it('renaming onto a place that already has an overlay does not overwrite it', async () => {
    const theirs = furnished();
    theirs.entities = { 'table-9': { x: 1, y: 1, prefabRef: { collectionName: 'OfficeCollection', id: 'table' } } } as never;
    storage = fakeMapStorage({ [WAM_PATH]: furnished(), [RENAMED_WAM_PATH]: theirs });
    global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
    expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(409);
    expect(db.room.update).not.toHaveBeenCalled();
    expect(storage.writes()).toEqual([]);
    expect(storage.read(RENAMED_WAM_PATH)).toEqual(theirs);
  });

  it('renaming onto a place that already holds the SAME items (an earlier try of this rename) goes through', async () => {
    storage = fakeMapStorage({ [WAM_PATH]: furnished(), [RENAMED_WAM_PATH]: furnished() });
    global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
    expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(200);
    expect(storage.writes()).toEqual([]);
  });

  it('renaming back to an earlier name does not hide the newer edits made under the other name', async () => {
    // lounge -> lounge-two (items copied), someone edits under lounge-two, then the room is renamed back to lounge.
    const newer = { ...furnished(), entities: { ...furnished().entities, 'plant-3': { x: 5, y: 5, prefabRef: { collectionName: 'FurnitureCollection', id: 'plant' } } } };
    storage = fakeMapStorage({ [WAM_PATH]: furnished(), [RENAMED_WAM_PATH]: newer });
    global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
    existing = roomRow({ slug: 'lounge-two', wamUrl: `${STORAGE_URL}/${RENAMED_WAM_PATH}` });
    const response = await save({ slug: 'lounge', mapUrl: OLD_MAP });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/Choose another name/);
    expect(db.room.update).not.toHaveBeenCalled();
    expect(storage.writes()).toEqual([]);
    expect(storage.read(RENAMED_WAM_PATH)).toEqual(newer);
    expect(storage.read(WAM_PATH)).toEqual(furnished());
  });
});

describe('when map-storage is not reachable', () => {
  it('still saves the details, and leaves the overlay alone', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    global.fetch = jest.fn(async () => {
      throw new Error('storage is down');
    }) as unknown as typeof fetch;
    const response = await save({ mapUrl: NEW_MAP, description: 'Saved while storage is down' });
    expect(response.status).toBe(200);
    expect((await response.json()).description).toBe('Saved while storage is down');
  });

  it('writes nothing when storage cannot say whether the overlay exists (a hiccup is not "missing")', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const writes: string[] = [];
    global.fetch = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'PUT' || method === 'PATCH') writes.push(method);
      return new Response('overloaded', { status: 503 });
    }) as unknown as typeof fetch;
    const response = await save({ mapUrl: NEW_MAP, description: 'Saved during a storage hiccup' });
    expect(response.status).toBe(200);
    expect(writes).toEqual([]);
  });
});

describe('two requests creating the same overlay at the same time', () => {
  const theirCreateArgs = () => ({
    publicMapStorageUrl: STORAGE_URL,
    apiToken: 'storage-token',
    playUrl: 'https://play.example.test',
    wamPath: RENAMED_WAM_PATH,
    mapUrl: OLD_MAP,
  });

  it('two saves renaming a room to the same new place write it once, and the second keeps the first', async () => {
    const [first, second] = await Promise.all([
      save({ slug: 'lounge-two', mapUrl: OLD_MAP }),
      save({ slug: 'lounge-two', mapUrl: OLD_MAP }),
    ]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(storage.writes().filter((call) => call.path === RENAMED_WAM_PATH && call.method === 'PUT')).toHaveLength(1);
    expect(untagged(storage.read(RENAMED_WAM_PATH))).toEqual(furnished());
  });

  it('a first visit and a room save creating the same file write it once (the other finds it and leaves it)', async () => {
    storage = fakeMapStorage();
    global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
    const args = { ...theirCreateArgs(), wamPath: WAM_PATH };
    const results = await Promise.all([ensureWamFile(args), ensureWamFile(args), ensureWamFile(args)]);
    expect(results.filter((result) => result === 'created')).toHaveLength(1);
    expect(results.filter((result) => result === 'present')).toHaveLength(2);
    expect(storage.writes()).toHaveLength(1);
  });

  it('an editor places an item right after the first creator wrote; the second creator does not wipe it', async () => {
    storage = fakeMapStorage();
    global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
    const args = { ...theirCreateArgs(), wamPath: WAM_PATH };
    const first = ensureWamFile(args);
    const second = ensureWamFile(args); // waits for the lock
    expect(await first).toBe('created');
    storage.editorEdit(WAM_PATH, (wam) => {
      wam.entities['chair-7'] = { x: 3, y: 3, prefabRef: { collectionName: 'FurnitureCollection', id: 'chair' } };
    });
    expect(await second).toBe('present');
    expect(Object.keys(storage.read(WAM_PATH)?.entities ?? {})).toEqual(['chair-7']);
  });

  it('every request to storage carries a time limit, so a stuck storage cannot keep the lock for long', async () => {
    await save({ slug: 'lounge-two', mapUrl: NEW_MAP }); // copies the overlay (a GET and a PUT) to the new place
    await save({ mapUrl: NEW_MAP }); // the original room is saved with the other map: swaps its map link (a PATCH)
    expect(storage.limitedMethods.length).toBeGreaterThan(0);
    expect(storage.limitedMethods.every((entry) => entry.endsWith(':true'))).toBe(true);
    expect(storage.limitedMethods).toContain('PUT:true');
    expect(storage.limitedMethods).toContain('PATCH:true'); // a swap really happened, and it carried a limit too
    expect(storage.read(WAM_PATH)).toMatchObject({ mapUrl: NEW_MAP });
  });

  it('a room that is busy being created is answered at once: the caller gets "skipped" and nothing is written', async () => {
    storage = fakeMapStorage();
    global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
    mockHeldLocks.add(`wam-create:${WAM_PATH}`); // another request holds this room's lock for the whole time
    const started = Date.now();
    expect(await ensureWamFile({ ...theirCreateArgs(), wamPath: WAM_PATH })).toBe('skipped');
    expect(Date.now() - started).toBeLessThan(2000); // a few short tries, never a long wait
    expect(storage.writes()).toEqual([]);
  });

  it('a busy room does not stop a rename from being refused cleanly (nothing changes, try again)', async () => {
    mockHeldLocks.add(`wam-create:${RENAMED_WAM_PATH}`);
    const response = await save({ slug: 'lounge-two', mapUrl: OLD_MAP });
    expect(response.status).toBe(503);
    expect(db.room.update).not.toHaveBeenCalled();
    expect(storage.writes()).toEqual([]);
  });

  it('a slow whole-file write finishes before the next creator looks, so it cannot be overwritten late', async () => {
    storage = fakeMapStorage();
    global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
    // Storage is slow to finish the first creator's PUT; the editor then furnishes the file the moment it lands.
    storage.hooks.slow = async () => {
      storage.hooks.slow = undefined;
      await new Promise((resolve) => setTimeout(resolve, 150));
    };
    const args = { ...theirCreateArgs(), wamPath: WAM_PATH };
    const first = ensureWamFile(args);
    const second = ensureWamFile(args);
    expect(await first).toBe('created');
    storage.editorEdit(WAM_PATH, (wam) => {
      wam.entities['chair-8'] = { x: 2, y: 2, prefabRef: { collectionName: 'FurnitureCollection', id: 'chair' } };
    });
    expect(await second).toBe('present');
    expect(storage.landed).toEqual([`PUT ${WAM_PATH}`]); // only one write ever landed
    expect(Object.keys(storage.read(WAM_PATH)?.entities ?? {})).toEqual(['chair-8']);
  });
});

describe('a rename and a visit at the same time (GPT review of #1116)', () => {
  const emptyOverlay = (mapUrl = OLD_MAP) => ({ version: '2.0.0', mapUrl, entities: {}, areas: [], entityCollections: [], metadata: {} });
  const visitNewPlace = () =>
    ensureWamFile({
      publicMapStorageUrl: STORAGE_URL,
      apiToken: 'storage-token',
      playUrl: 'https://play.example.test',
      wamPath: RENAMED_WAM_PATH,
      mapUrl: OLD_MAP,
    });

  it('a visit the moment the new name is saved finds the furniture already there, not an empty overlay', async () => {
    let visit: Promise<string> | undefined;
    db.room.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
      // The new name is being committed; a first visit to the new address happens right now. The new address is still
      // reserved, so the visit waits its few short tries and comes in once the rename lets go.
      if (data.slug) visit = visitNewPlace();
      lastSaved = { ...existing, ...data } as typeof existing;
      return lastSaved;
    });
    expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(200);
    expect(await visit).toBe('present');
    expect(untagged(storage.read(RENAMED_WAM_PATH))).toEqual(furnished());
  });

  it('an empty overlay already sitting at the new address is filled with the furniture, in one atomic patch', async () => {
    storage.seed(RENAMED_WAM_PATH, emptyOverlay());
    expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(200);
    expect(untagged(storage.read(RENAMED_WAM_PATH))).toEqual(furnished());
    expect(storage.writes().every((call) => call.method === 'PATCH')).toBe(true);
  });

  it('an empty overlay that gets furnished by an editor just before the fill is not overwritten', async () => {
    storage.seed(RENAMED_WAM_PATH, emptyOverlay());
    storage.hooks.beforeRequest = (call) => {
      if (call.method === 'PATCH' && call.path === RENAMED_WAM_PATH) {
        storage.hooks.beforeRequest = undefined;
        storage.editorEdit(RENAMED_WAM_PATH, (wam) => {
          wam.entities['table-2'] = { x: 9, y: 9, prefabRef: { collectionName: 'OfficeCollection', id: 'table' } };
        });
      }
    };
    // Their newer items differ from the old room's: the rename is refused, both files stay as they are.
    expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(409);
    expect(db.room.update).not.toHaveBeenCalled();
    expect(Object.keys(storage.read(RENAMED_WAM_PATH)?.entities ?? {})).toEqual(['table-2']);
    expect(storage.read(WAM_PATH)).toEqual(furnished());
  });

  it('if the furniture cannot be moved, the rename is refused and nothing changes; saving again works', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    let broken = true;
    global.fetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (broken && (init?.method ?? '').toUpperCase() === 'PUT') return new Response('boom', { status: 500 });
      return storage.handler(url, init);
    }) as unknown as typeof fetch;

    const refused = await save({ slug: 'lounge-two', mapUrl: OLD_MAP });
    expect(refused.status).toBe(503);
    expect(db.room.update).not.toHaveBeenCalled(); // the room keeps its old name
    expect(storage.read(WAM_PATH)).toEqual(furnished());

    broken = false;
    expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(200);
    expect(untagged(storage.read(RENAMED_WAM_PATH))).toEqual(furnished());
  });

  it('if storage cannot say whether the old overlay exists, the rename is refused', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    global.fetch = jest.fn(async () => new Response('overloaded', { status: 503 })) as unknown as typeof fetch;
    expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(503);
    expect(db.room.update).not.toHaveBeenCalled();
  });

  it('a room with no overlay yet can be renamed (nothing to move)', async () => {
    storage = fakeMapStorage();
    global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
    expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(200);
    expect(db.room.update).toHaveBeenCalled();
  });
});

describe('a rename reserves the new address until the new name is saved (CodeRabbit on #1116)', () => {
  it('the new name is saved while the new address is still locked, so nobody can write there in between', async () => {
    let lockedWhileSaving: boolean | undefined;
    db.room.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
      if (data.slug) lockedWhileSaving = mockHeldLocks.has(`wam-create:${RENAMED_WAM_PATH}`);
      lastSaved = { ...existing, ...data } as typeof existing;
      return lastSaved;
    });
    expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(200);
    expect(lockedWhileSaving).toBe(true);
    expect(mockHeldLocks.size).toBe(0); // and let go afterwards
  });

  it('a room that lost the race for the name writes nothing: the winner got it while this one waited for the lock', async () => {
    // The first look (before the lock) finds the name free; by the time the lock is held another room has taken it.
    let nameLooks = 0;
    db.room.findUnique.mockImplementation(async ({ where, select }: { where: { id?: string; worldId_slug?: unknown }; select?: { mapUrl?: boolean } }) => {
      if (where.id) return select?.mapUrl ? { mapUrl: (lastSaved ?? existing).mapUrl, slug: (lastSaved ?? existing).slug } : existing;
      nameLooks += 1;
      return nameLooks === 1 ? null : { id: 'room-2', slug: 'lounge-two' };
    });
    const response = await save({ slug: 'lounge-two', mapUrl: OLD_MAP });
    expect(response.status).toBe(409);
    expect(db.room.update).not.toHaveBeenCalled();
    expect(storage.writes()).toEqual([]); // no copy at the winner's address
    expect(storage.read(RENAMED_WAM_PATH)).toBeUndefined();
  });

  it('a room with no overlay that wins the name is not left with the loser\'s furniture', async () => {
    // Room 2 (no overlay) takes the name while room 1 (furnished) is looking. Room 1 is refused before it copies.
    storage = fakeMapStorage({ [WAM_PATH]: furnished() });
    global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
    let nameLooks = 0;
    db.room.findUnique.mockImplementation(async ({ where, select }: { where: { id?: string }; select?: { mapUrl?: boolean } }) => {
      if (where.id) return select?.mapUrl ? { mapUrl: (lastSaved ?? existing).mapUrl, slug: (lastSaved ?? existing).slug } : existing;
      nameLooks += 1;
      return nameLooks === 1 ? null : { id: 'room-2' };
    });
    expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(409);
    expect(storage.read(RENAMED_WAM_PATH)).toBeUndefined();
  });
});

describe('creating a room and renaming a room to the same name (Opus L1 on #1116)', () => {
  const create = (slug: string) =>
    createRoom(
      new NextRequest('http://localhost:3333/api/admin/rooms', {
        method: 'POST',
        headers: { Authorization: 'Bearer test-admin-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ worldId: '8c6f0f64-6d8e-4a53-9f0b-6f3a1d3f0a10', slug, name: 'Another room', mapUrl: OLD_MAP }),
      })
    );

  it('a new room is inserted while its address is locked', async () => {
    let lockedWhileInserting: boolean | undefined;
    db.room.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
      lockedWhileInserting = mockHeldLocks.has(`wam-create:${RENAMED_WAM_PATH}`);
      return { ...existing, ...data, id: 'room-2' };
    });
    expect((await create('lounge-two')).status).toBe(201);
    expect(lockedWhileInserting).toBe(true);
    expect(mockHeldLocks.size).toBe(0);
  });

  it('a room cannot be created with a name a rename is just moving furniture to; the rename goes through and keeps its copy', async () => {
    let creation: Response | undefined;
    // The rename has passed its name check and is copying; right then somebody creates a room with that name.
    storage.hooks.slow = async () => {
      storage.hooks.slow = undefined;
      creation = await create('lounge-two');
    };
    expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(200);
    expect(creation?.status).toBe(503);
    expect(db.room.create).not.toHaveBeenCalled();
    expect(untagged(storage.read(RENAMED_WAM_PATH))).toEqual(furnished()); // the copy is the renamed room's, nothing else claimed it
  });

  it('a rename cannot go on once a room with that name was created: nothing is copied', async () => {
    expect((await create('lounge-two')).status).toBe(201);
    // The new room now holds the name; the rename looks again inside its lock and finds it taken.
    db.room.findUnique.mockImplementation(async ({ where }: { where: { id?: string } }) => (where.id ? existing : { id: 'room-2' }));
    expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(409);
    expect(storage.read(RENAMED_WAM_PATH)).toBeUndefined();
  });
});

describe('what a rename that did not finish leaves behind (CodeRabbit on #1116)', () => {
  const create = (slug: string, mapUrl = OLD_MAP) =>
    createRoom(
      new NextRequest('http://localhost:3333/api/admin/rooms', {
        method: 'POST',
        headers: { Authorization: 'Bearer test-admin-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ worldId: '8c6f0f64-6d8e-4a53-9f0b-6f3a1d3f0a10', slug, name: 'Another room', mapUrl }),
      })
    );

  it('(a) a rename that failed to save and was never retried does not block the name: a new room starts from an empty overlay on its own map', async () => {
    db.room.update.mockRejectedValueOnce(new Error('database down'));
    expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBeGreaterThanOrEqual(500);
    expect(untagged(storage.read(RENAMED_WAM_PATH))).toEqual(furnished()); // the unfinished copy stays (never deleted) ...
    const response = await create('lounge-two', NEW_MAP); // the new room has another map
    expect(response.status).toBe(201);
    expect(db.room.create).toHaveBeenCalledTimes(1);
    // ... but it is emptied for the new room, tag gone, and the original room's own overlay is untouched
    expect(storage.read(RENAMED_WAM_PATH)).toMatchObject({ mapUrl: NEW_MAP, entities: {}, areas: [], vendor: {} });
    expect(storage.read(WAM_PATH)).toEqual(furnished());
  });

  it('(b) the copy a lost race between two renames of one room leaves behind does not block the name either', async () => {
    db.room.update.mockImplementation(async ({ where }: { where: { id: string; slug?: string } }) => {
      if (where.slug) throw Object.assign(new Error('Record to update not found'), { code: 'P2025' });
      return existing;
    });
    expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(409);
    db.room.update.mockReset();
    expect((await create('lounge-two')).status).toBe(201);
    expect(storage.read(RENAMED_WAM_PATH)).toMatchObject({ entities: {}, areas: [] });
  });

  it('(c) a tag that could not be taken off does not block the name once the room has left it', async () => {
    storage.hooks.beforeRequest = (call) => {
      if (call.method === 'PATCH' && call.path === RENAMED_WAM_PATH) {
        storage.hooks.beforeRequest = undefined;
        storage.editorEdit(RENAMED_WAM_PATH, (wam) => {
          wam.vendor = { ...(wam.vendor as object), access: 'members' };
        });
      }
    };
    expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(200); // saved, tag stays
    expect(storage.read(RENAMED_WAM_PATH)?.vendor).toMatchObject({ universeRenameCopy: { roomId: 'room-1' } });
    // The room has since left that name (here: it is gone), so a new room may take it.
    expect((await create('lounge-two')).status).toBe(201);
    expect(storage.read(RENAMED_WAM_PATH)).toMatchObject({ entities: {}, areas: [] });
  });

  it('an edit that lands between reading the unfinished copy and emptying it stops the emptying: 503, nothing created, the edit stays (Opus, patch precondition)', async () => {
    db.room.update.mockRejectedValueOnce(new Error('database down'));
    await save({ slug: 'lounge-two', mapUrl: OLD_MAP });
    // The copy was read as untouched; just before the emptying patch lands, somebody places an item and an area in it.
    storage.hooks.beforeRequest = (call) => {
      if (call.method === 'PATCH' && call.path === RENAMED_WAM_PATH) {
        storage.hooks.beforeRequest = undefined;
        storage.editorEdit(RENAMED_WAM_PATH, (wam) => {
          Object.assign(wam.entities, { 'chair-theirs': { x: 9, y: 9, prefabRef: { collectionName: 'FurnitureCollection', id: 'chair' } } });
        });
      }
    };
    const response = await create('lounge-two', NEW_MAP);
    expect(response.status).toBe(503);
    expect(db.room.create).not.toHaveBeenCalled();
    // The patch tested items, areas and the vendor block against what was read, so none of it was applied.
    const stored = storage.read(RENAMED_WAM_PATH);
    expect(Object.keys(stored?.entities ?? {}).sort()).toEqual(['chair-1', 'chair-theirs']);
    expect(stored?.mapUrl).toBe(OLD_MAP);
    expect(stored?.vendor).toMatchObject({ universeRenameCopy: expect.anything() });
  });

  it('a copy somebody has edited is not emptied: it is left as the leftover it is, as before', async () => {
    db.room.update.mockRejectedValueOnce(new Error('database down'));
    await save({ slug: 'lounge-two', mapUrl: OLD_MAP });
    storage.editorEdit(RENAMED_WAM_PATH, (wam) => {
      Object.assign(wam.entities, { 'chair-theirs': { x: 9, y: 9, prefabRef: { collectionName: 'FurnitureCollection', id: 'chair' } } });
    });
    expect((await create('lounge-two')).status).toBe(201);
    expect(Object.keys(storage.read(RENAMED_WAM_PATH)?.entities ?? {}).sort()).toEqual(['chair-1', 'chair-theirs']);
  });

  it('a room created while the name is already taken is refused before anything in storage is touched', async () => {
    db.room.update.mockRejectedValueOnce(new Error('database down'));
    await save({ slug: 'lounge-two', mapUrl: OLD_MAP });
    let looks = 0;
    db.room.findUnique.mockImplementation(async ({ where, select }: { where: { id?: string }; select?: { mapUrl?: boolean } }) => {
      if (where.id) return select?.mapUrl ? { mapUrl: (lastSaved ?? existing).mapUrl, slug: (lastSaved ?? existing).slug } : existing;
      looks += 1;
      return looks === 1 ? null : { id: 'room-3' }; // free at the first look, taken by the time the lock is held
    });
    const writesBefore = storage.writes().length;
    expect((await create('lounge-two')).status).toBe(409);
    expect(storage.writes().length).toBe(writesBefore);
    expect(db.room.create).not.toHaveBeenCalled();
  });

  it('a room with a name nobody used, or one with ordinary leftover furniture and no rename tag, is created as before', async () => {
    expect((await create('brand-new')).status).toBe(201);
    storage.seed(RENAMED_WAM_PATH, furnished());
    expect((await create('lounge-two')).status).toBe(201); // old behaviour kept: only an unfinished rename copy is refused
  });

  it('when storage cannot say what is at the address, no room is created: 503', async () => {
    storage.hooks.beforeRequest = () => undefined;
    global.fetch = jest.fn(async () => new Response('down', { status: 503 })) as unknown as typeof fetch;
    expect((await create('lounge-two')).status).toBe(503);
    expect(db.room.create).not.toHaveBeenCalled();
  });

  it('a rename commits only if the room still has the name it was copied from; a second rename that lost the race gets 409', async () => {
    // Another rename of this same room (to another name) was saved first, so the room no longer has the slug this request read.
    db.room.update.mockImplementation(async ({ where }: { where: { id: string; slug?: string } }) => {
      if (where.slug) throw Object.assign(new Error('Record to update not found'), { code: 'P2025' });
      return existing;
    });
    const response = await save({ slug: 'lounge-two', mapUrl: OLD_MAP });
    expect(response.status).toBe(409);
    expect(db.room.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'room-1', slug: 'lounge' } }));
    // What the stale rename copied is an unfinished copy: it does not block the name.
    db.room.update.mockReset();
    expect((await create('lounge-two')).status).toBe(201);
  });

  it('a details save that sends the unchanged name does not move a room that was renamed while it waited (GPT read of #1116)', async () => {
    // The details form sends the name it read on every save. The full form save is paused right before it writes; a
    // rename A -> B commits, an item is placed at B; then the paused save resumes. The room must stay at B.
    const row: Record<string, unknown> = { ...existing };
    db.room.findUnique.mockImplementation(async ({ where }: { where: { id?: string } }) => (where.id ? { ...row } : null));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reachedPause: () => void = () => undefined;
    const paused = new Promise<void>((resolve) => {
      reachedPause = resolve;
    });
    let firstUpdate = true;
    db.room.update.mockImplementation(async ({ where, data }: { where: { slug?: string }; data: Record<string, unknown> }) => {
      if (firstUpdate) {
        firstUpdate = false;
        reachedPause();
        await gate;
      }
      if (where.slug !== undefined && where.slug !== row.slug) {
        throw Object.assign(new Error('Record to update not found'), { code: 'P2025' });
      }
      Object.assign(row, data);
      return { ...row };
    });

    const fullFormSave = save({ slug: 'lounge', name: 'Lounge, new name', description: 'A place to sit', mapUrl: OLD_MAP });
    await paused;
    expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(200); // the rename commits meanwhile
    storage.editorEdit(RENAMED_WAM_PATH, (wam) => {
      Object.assign(wam.entities, { 'chair-new': { x: 3, y: 3, prefabRef: { collectionName: 'FurnitureCollection', id: 'chair' } } });
    });
    release();
    expect((await fullFormSave).status).toBe(200);

    expect(row.slug).toBe('lounge-two'); // not moved back to the old name
    expect(row.name).toBe('Lounge, new name'); // the other fields of the form were still saved
    expect(Object.keys(storage.read(RENAMED_WAM_PATH)?.entities ?? {}).sort()).toEqual(['chair-1', 'chair-new']);
  });

  it('a rename made from a page loaded before the room was renamed is refused (409) and changes nothing (Opus M1 on #1116)', async () => {
    // The room is now called lounge-two; the person's page still shows "lounge" and asks for "lounge-three".
    existing = roomRow({ slug: 'lounge-two' });
    storage.seed('play.example.test/acme/main/lounge-two/map.wam', furnished());
    const writesBefore = storage.writes().length;
    const response = await save({ slug: 'lounge-three', expectedSlug: 'lounge', name: 'Stale edit' });
    expect(response.status).toBe(409);
    expect(db.room.update).not.toHaveBeenCalled();
    expect(storage.writes().length).toBe(writesBefore);
  });

  it('a rename from an up-to-date page (expectedSlug is the current name) goes through', async () => {
    const response = await save({ slug: 'lounge-two', expectedSlug: 'lounge', mapUrl: OLD_MAP });
    expect(response.status).toBe(200);
    expect(db.room.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'room-1', slug: 'lounge' } }));
  });

  it('a stale details save that sends only the fields its person changed leaves the name and the other fields alone (Opus L1 on #1116)', async () => {
    existing = roomRow({ slug: 'lounge-two', name: 'Renamed by somebody', description: 'Their words' });
    await save({ isPublic: false });
    expect(db.room.update).toHaveBeenCalledWith(expect.objectContaining({ data: { isPublic: false } }));
  });

  it('a save of anything finishes a map swap that failed at storage earlier, keeping the placed items (Opus M1 on #1116)', async () => {
    // The database already has the new map; the file in storage still points at the old one.
    existing = roomRow({ mapUrl: NEW_MAP });
    const response = await save({ description: 'Only the words change' });
    expect(response.status).toBe(200);
    expect(storage.read(WAM_PATH)).toEqual({ ...furnished(NEW_MAP) });
  });

  it('a template room takes its template\'s current map link on a save that does not send the map (Opus L1 on #1116)', async () => {
    existing = roomRow({ templateMapId: TEMPLATE_ID });
    db.roomTemplateMap.findUnique.mockResolvedValue({ id: TEMPLATE_ID, isActive: true, mapUrl: NEW_MAP });
    const response = await save({ description: 'Template room, new words' });
    expect(response.status).toBe(200);
    expect(db.room.update).toHaveBeenCalledWith(expect.objectContaining({ data: { description: 'Template room, new words' } }));
    // The link is refreshed after the save, and only if the room is still exactly as that save left it.
    expect(db.room.updateMany).toHaveBeenCalledWith({
      where: { id: 'room-1', templateMapId: TEMPLATE_ID, mapUrl: OLD_MAP },
      data: { mapUrl: NEW_MAP },
    });
    expect(storage.read(WAM_PATH)).toEqual(furnished(NEW_MAP)); // map link swapped, items kept
  });

  it('a switch to a custom map that commits while a template save is running is not overwritten by the template (Opus M1 P1 on #1116)', async () => {
    existing = roomRow({ templateMapId: TEMPLATE_ID });
    db.roomTemplateMap.findUnique.mockResolvedValue({ id: TEMPLATE_ID, isActive: true, mapUrl: NEW_MAP });
    // By the time the refresh runs, the room has left its template: nothing matches the condition, nothing is written.
    db.room.updateMany.mockResolvedValue({ count: 0 });
    const response = await save({ description: 'Template room, new words' });
    expect(response.status).toBe(200);
    expect(db.room.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ templateMapId: TEMPLATE_ID, mapUrl: OLD_MAP }) })
    );
    expect(storage.read(WAM_PATH)).toEqual(furnished()); // the file keeps the room's own map
  });

  it('a save does not put an older map in the file when the map changed while the save was running (Opus L1 P2 on #1116)', async () => {
    // This save was written when the room still had the old map; before the file is synchronised another save changes it.
    const base = existing;
    db.room.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
      lastSaved = { ...base, ...data, mapUrl: NEW_MAP } as typeof existing; // the other save landed first
      return { ...base, ...data }; // what this save returned still shows the old map
    });
    const response = await save({ description: 'Only the words change' });
    expect(response.status).toBe(200);
    expect(storage.read(WAM_PATH)).toEqual(furnished(NEW_MAP)); // the file follows the room as it is now
  });

  it('a failing template refresh after the save committed does not turn the save into an error (Opus L1 P10 on #1116)', async () => {
    existing = roomRow({ templateMapId: TEMPLATE_ID });
    db.roomTemplateMap.findUnique.mockRejectedValue(new Error('database hiccup'));
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await save({ description: 'Saved words' });
    expect(response.status).toBe(200);
    expect(db.room.update).toHaveBeenCalledWith(expect.objectContaining({ data: { description: 'Saved words' } }));
    expect(log).toHaveBeenCalled();
  });

  it('a room deleted or renamed between the save and the file check gets no file at its old address (Opus I2 P9 on #1116)', async () => {
    const info = jest.spyOn(console, 'info').mockImplementation(() => undefined);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    storage = fakeMapStorage({}); // no overlay file yet: a check would create one
    global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
    db.room.findUnique.mockImplementation(async ({ where, select }: { where: { id?: string }; select?: { mapUrl?: boolean } }) => {
      if (!where.id) return null;
      return select?.mapUrl ? null : existing; // gone by the time the map link is looked at
    });
    expect((await save({ description: 'Words' })).status).toBe(200);
    expect(storage.writes()).toEqual([]);
    db.room.findUnique.mockImplementation(async ({ where, select }: { where: { id?: string }; select?: { mapUrl?: boolean } }) => {
      if (!where.id) return null;
      return select?.mapUrl ? { mapUrl: OLD_MAP, slug: 'renamed-meanwhile' } : existing;
    });
    expect((await save({ description: 'Words again' })).status).toBe(200);
    expect(storage.writes()).toEqual([]);
    // The log says the real reason, not that storage could not answer (Opus I1).
    expect(info).toHaveBeenCalledWith(expect.stringContaining('gone or has another address'));
    expect(warn).not.toHaveBeenCalled();
  });

  it('a slow details save cannot roll the playable map back: a map change that finished while it waited is kept (GPT High on #1116)', async () => {
    // The save looked at the room when it had map A. While it waits for storage, another save switches the room to map B
    // (database and file). When the slow save goes on, the file already says B: it must stay B.
    let roomMap = OLD_MAP;
    db.room.findUnique.mockImplementation(async ({ where, select }: { where: { id?: string }; select?: { mapUrl?: boolean } }) => {
      if (!where.id) return null;
      return select?.mapUrl ? { mapUrl: roomMap, slug: 'lounge' } : existing;
    });
    storage.hooks.beforeRequest = (call) => {
      if (call.method === 'GET' && call.path === WAM_PATH) {
        storage.hooks.beforeRequest = undefined;
        roomMap = NEW_MAP; // the other save commits ...
        storage.editorEdit(WAM_PATH, (wam) => {
          wam.mapUrl = NEW_MAP; // ... and brings the file to map B
        });
      }
    };
    expect((await save({ description: 'Slow words' })).status).toBe(200);
    expect(storage.read(WAM_PATH)).toEqual(furnished(NEW_MAP));
    expect(storage.writes()).toEqual([]); // nothing was written by the slow save
  });

  it('a file is only changed while the room still owns its address, asked again once the lock is held (GPT on #1116)', async () => {
    // The file does not match the map the save saw, so a change is considered; by the time the lock is held the room has
    // been renamed away from this address (and another room may reuse it): nothing is written there.
    storage.editorEdit(WAM_PATH, (wam) => {
      wam.mapUrl = NEW_MAP;
    });
    let looks = 0;
    db.room.findUnique.mockImplementation(async ({ where, select }: { where: { id?: string }; select?: { mapUrl?: boolean } }) => {
      if (!where.id) return null;
      if (!select?.mapUrl) return existing;
      looks += 1;
      return { mapUrl: OLD_MAP, slug: looks === 1 ? 'lounge' : 'lounge-renamed' };
    });
    const info = jest.spyOn(console, 'info').mockImplementation(() => undefined);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect((await save({ description: 'Words' })).status).toBe(200);
    expect(storage.writes()).toEqual([]);
    expect(storage.read(WAM_PATH)?.mapUrl).toBe(NEW_MAP);
    // Left under the lock: logged as the room having left, not as storage being unsure.
    expect(info).toHaveBeenCalledWith(expect.stringContaining('gone or has another address'));
    expect(warn).not.toHaveBeenCalled();
  });

  it('a save that has to change the file does it under the per-room lock, and a file that already matches needs no lock (GPT on #1116)', async () => {
    expect((await save({ description: 'Words' })).status).toBe(200);
    expect(mockLock).not.toHaveBeenCalled();
    existing = roomRow({ mapUrl: NEW_MAP });
    expect((await save({ description: 'More words' })).status).toBe(200);
    expect(mockLock).toHaveBeenCalledWith(`wam-create:${WAM_PATH}`);
    expect(storage.read(WAM_PATH)).toEqual(furnished(NEW_MAP));
  });

  it('the address stored on the room is only updated while the room still has the name this save used (GPT on #1116)', async () => {
    existing = roomRow({ wamUrl: null });
    expect((await save({ description: 'Words' })).status).toBe(200);
    expect(db.room.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'room-1', slug: 'lounge' }, data: { wamUrl: `${STORAGE_URL}/${WAM_PATH}` } })
    );
  });

  it('a save that finds the file wrong and loses the lock race to a newer map follows the room to the newest map (Opus L1 Q1 on #1116)', async () => {
    // The file is wrong (a third link from an earlier failed swap). This save takes the lock and reads map A; another save
    // commits map B, finds the lock busy and leaves. Under the lock this save must look again and bring the file to B.
    storage.editorEdit(WAM_PATH, (wam) => {
      wam.mapUrl = 'https://maps.example.test/stale-third.tmj';
    });
    let looks = 0;
    db.room.findUnique.mockImplementation(async ({ where, select }: { where: { id?: string }; select?: { mapUrl?: boolean } }) => {
      if (!where.id) return null;
      if (!select?.mapUrl) return existing;
      looks += 1;
      return { mapUrl: looks <= 2 ? OLD_MAP : NEW_MAP, slug: 'lounge' }; // first look, then the look under the lock, then B
    });
    expect((await save({ description: 'Words' })).status).toBe(200);
    expect(storage.read(WAM_PATH)).toEqual(furnished(NEW_MAP)); // the file ends on B, the items stay
  });

  it('a map link on a room without a template clears the template id as well, whatever was read before (Opus I2 on #1116)', async () => {
    expect((await save({ mapUrl: NEW_MAP })).status).toBe(200);
    expect(db.room.update).toHaveBeenCalledWith(expect.objectContaining({ data: { mapUrl: NEW_MAP, templateMapId: null } }));
  });

  it('a room renamed after the file was already changed is treated as having left: no address update, no error log (Opus Info on #1116)', async () => {
    existing = roomRow({ wamUrl: null }); // an address update would be attempted for a room that stayed
    storage.editorEdit(WAM_PATH, (wam) => {
      wam.mapUrl = 'https://maps.example.test/stale-third.tmj';
    });
    let looks = 0;
    db.room.findUnique.mockImplementation(async ({ where, select }: { where: { id?: string }; select?: { mapUrl?: boolean } }) => {
      if (!where.id) return null;
      if (!select?.mapUrl) return existing;
      looks += 1;
      return { mapUrl: OLD_MAP, slug: looks <= 2 ? 'lounge' : 'lounge-renamed' }; // renamed while the lock was held
    });
    const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'info').mockImplementation(() => undefined);
    expect((await save({ description: 'Words' })).status).toBe(200);
    expect(storage.read(WAM_PATH)?.mapUrl).toBe(OLD_MAP); // the first round did write
    expect(db.room.update).toHaveBeenCalledTimes(1); // only the save itself: no address update for a room that left
    expect(errors).not.toHaveBeenCalled();
  });

  it('a map link sent for a room that still has a template makes it a custom-map room, so the template cannot replace it later (Opus I1 on #1116)', async () => {
    existing = roomRow({ templateMapId: TEMPLATE_ID });
    db.roomTemplateMap.findUnique.mockResolvedValue({ id: TEMPLATE_ID, isActive: true, mapUrl: OLD_MAP });
    expect((await save({ mapUrl: NEW_MAP })).status).toBe(200);
    expect(db.room.update).toHaveBeenCalledWith(expect.objectContaining({ data: { mapUrl: NEW_MAP, templateMapId: null } }));
    expect(db.room.updateMany).not.toHaveBeenCalled(); // no template refresh for a map that was sent
  });

  it('a template room whose template is gone or switched off keeps its map link and the save still works', async () => {
    existing = roomRow({ templateMapId: TEMPLATE_ID });
    db.roomTemplateMap.findUnique.mockResolvedValue({ id: TEMPLATE_ID, isActive: false, mapUrl: NEW_MAP });
    expect((await save({ description: 'Words' })).status).toBe(200);
    expect(db.room.update).toHaveBeenCalledWith(expect.objectContaining({ data: { description: 'Words' } }));
    expect(storage.writes()).toEqual([]);
  });

  it('a save that is not a rename still updates by id alone', async () => {
    await save({ description: 'Only the words change' });
    expect(db.room.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'room-1' } }));
  });
});

describe('a copy that storage refuses is filled from the old room read again (CodeRabbit on #1116)', () => {
  it('an item the editor removed meanwhile does not come back through the fallback', async () => {
    // The copy is refused because an empty file appeared at the new place; at that very moment the editor removes
    // everything from the old room. The fallback must use the old room as it is now, not as it was read earlier.
    const empty = { ...furnished(), entities: {}, areas: [] };
    storage.hooks.slow = async () => {
      storage.hooks.slow = undefined;
      storage.seed(RENAMED_WAM_PATH, empty);
      storage.editorEdit(WAM_PATH, (wam) => {
        wam.entities = {};
        wam.areas = [];
      });
    };
    expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(200);
    expect(storage.refused).toEqual([RENAMED_WAM_PATH]);
    expect(storage.read(RENAMED_WAM_PATH)?.entities).toEqual({});
    expect(storage.read(RENAMED_WAM_PATH)?.areas).toEqual([]);
  });
});

describe('create-only writes (paired with map-storage, game #2260)', () => {
  const theirItem = { 'table-9': { x: 1, y: 1, prefabRef: { collectionName: 'OfficeCollection', id: 'table' } } };
  const createArgs = (wamPath: string) => ({
    publicMapStorageUrl: STORAGE_URL,
    apiToken: 'storage-token',
    playUrl: 'https://play.example.test',
    wamPath,
    mapUrl: OLD_MAP,
  });
  /** The file gets furnished at the very moment Orbit's creating PUT reaches storage (a write that arrives late). */
  const furnishJustBeforeThePut = (path: string) => {
    storage.hooks.slow = async () => {
      storage.hooks.slow = undefined;
      storage.seed(path, { ...furnished(), entities: theirItem });
    };
  };

  it('every write that creates a file asks to create only', async () => {
    storage = fakeMapStorage();
    global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
    await ensureWamFile(createArgs(WAM_PATH));
    expect(storage.createOnlyPuts).toEqual([WAM_PATH]);

    storage = fakeMapStorage({ [WAM_PATH]: furnished() });
    global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
    expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(200); // the copy to the new place
    expect(storage.createOnlyPuts).toEqual([RENAMED_WAM_PATH]);
  });

  it('a creating write that arrives after someone furnished the file is refused and changes nothing', async () => {
    storage = fakeMapStorage();
    global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
    furnishJustBeforeThePut(WAM_PATH);
    expect(await ensureWamFile(createArgs(WAM_PATH))).toBe('present'); // storage said 412: the file is there, not an error
    expect(storage.refused).toEqual([WAM_PATH]);
    expect(storage.landed).toEqual([]);
    expect(storage.read(WAM_PATH)?.entities).toEqual(theirItem);
  });

  it('a copy that arrives after someone furnished the new place is refused; theirs stays and the rename is refused (different items)', async () => {
    furnishJustBeforeThePut(RENAMED_WAM_PATH);
    expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(409);
    expect(storage.refused).toEqual([RENAMED_WAM_PATH]);
    expect(storage.read(RENAMED_WAM_PATH)?.entities).toEqual(theirItem);
    expect(storage.read(WAM_PATH)).toEqual(furnished()); // the old overlay is untouched
  });

  it('a copy refused because an EMPTY file appeared there fills it with the furniture, atomically', async () => {
    const empty = { ...furnished(), entities: {}, areas: [] };
    storage.hooks.slow = async () => {
      storage.hooks.slow = undefined;
      storage.seed(RENAMED_WAM_PATH, empty);
    };
    expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(200);
    expect(storage.refused).toEqual([RENAMED_WAM_PATH]);
    expect(untagged(storage.read(RENAMED_WAM_PATH))).toEqual(furnished());
  });

  it('a room save whose creating write is refused still brings the map link up to date', async () => {
    storage = fakeMapStorage();
    global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
    existing = roomRow({ wamUrl: null });
    storage.hooks.slow = async () => {
      storage.hooks.slow = undefined;
      storage.seed(WAM_PATH, { ...furnished(OLD_MAP), entities: theirItem });
    };
    expect((await save({ mapUrl: NEW_MAP })).status).toBe(200);
    expect(storage.refused).toEqual([WAM_PATH]);
    expect(storage.read(WAM_PATH)).toMatchObject({ mapUrl: NEW_MAP, entities: theirItem });
  });

  describe('a rename that is tried again (Opus N1 on #1116)', () => {
    const chair = (id: string) => ({ [id]: { x: 5, y: 5, prefabRef: { collectionName: 'FurnitureCollection', id: 'chair' } } });

    it('a retry refreshes the room\'s own untouched copy, even though the old room was edited after the first try', async () => {
      // First try: the items are copied to the new place, but saving the new name fails.
      db.room.update.mockRejectedValueOnce(new Error('database down'));
      expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBeGreaterThanOrEqual(500);
      expect(untagged(storage.read(RENAMED_WAM_PATH))).toEqual(furnished());
      // The old room is edited meanwhile (the new name was never saved, so nobody works in the copy).
      storage.editorEdit(WAM_PATH, (wam) => {
        Object.assign(wam.entities, chair('chair-new'));
      });
      // Second try goes through and the new place now has the newer items.
      expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(200);
      expect(Object.keys(storage.read(RENAMED_WAM_PATH)?.entities ?? {}).sort()).toEqual(['chair-1', 'chair-new']);
      expect(Object.keys(storage.read(WAM_PATH)?.entities ?? {}).sort()).toEqual(['chair-1', 'chair-new']);
    });

    it('a copy somebody has edited since is NOT refreshed: the rename is refused and their edit stays', async () => {
      db.room.update.mockRejectedValueOnce(new Error('database down'));
      await save({ slug: 'lounge-two', mapUrl: OLD_MAP });
      storage.editorEdit(RENAMED_WAM_PATH, (wam) => {
        Object.assign(wam.entities, chair('chair-theirs'));
      });
      storage.editorEdit(WAM_PATH, (wam) => {
        Object.assign(wam.entities, chair('chair-new'));
      });
      expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(409);
      expect(Object.keys(storage.read(RENAMED_WAM_PATH)?.entities ?? {}).sort()).toEqual(['chair-1', 'chair-theirs']);
    });

    it('an unfinished copy that came from a different old address (another room\'s) is refreshed too: the name is not blocked for good', async () => {
      db.room.update.mockRejectedValueOnce(new Error('database down'));
      await save({ slug: 'lounge-two', mapUrl: OLD_MAP });
      storage.editorEdit(RENAMED_WAM_PATH, (wam) => {
        wam.vendor = { universeRenameCopy: { ...(wam.vendor as { universeRenameCopy: object }).universeRenameCopy, from: 'play.example.test/acme/main/other/map.wam', roomId: 'room-9' } };
      });
      storage.editorEdit(WAM_PATH, (wam) => {
        Object.assign(wam.entities, chair('chair-new'));
      });
      expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(200);
      expect(Object.keys(storage.read(RENAMED_WAM_PATH)?.entities ?? {}).sort()).toEqual(['chair-1', 'chair-new']);
    });

    it('a tagged copy that somebody edited is NOT taken over by another room: 409, their edit stays', async () => {
      db.room.update.mockRejectedValueOnce(new Error('database down'));
      await save({ slug: 'lounge-two', mapUrl: OLD_MAP });
      storage.editorEdit(RENAMED_WAM_PATH, (wam) => {
        wam.vendor = { universeRenameCopy: { ...(wam.vendor as { universeRenameCopy: object }).universeRenameCopy, roomId: 'room-9' } };
        Object.assign(wam.entities, chair('chair-theirs'));
      });
      storage.editorEdit(WAM_PATH, (wam) => {
        Object.assign(wam.entities, chair('chair-new'));
      });
      expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(409);
      expect(Object.keys(storage.read(RENAMED_WAM_PATH)?.entities ?? {}).sort()).toEqual(['chair-1', 'chair-theirs']);
    });

    it('while the new name is not saved the copy names the room that made it; once it is saved the tag is taken off', async () => {
      db.room.update.mockRejectedValueOnce(new Error('database down'));
      await save({ slug: 'lounge-two', mapUrl: OLD_MAP });
      expect((storage.read(RENAMED_WAM_PATH)?.vendor as { universeRenameCopy: { roomId: string } }).universeRenameCopy.roomId).toBe('room-1');
      expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(200);
      expect(untagged(storage.read(RENAMED_WAM_PATH))).toEqual(furnished());
      expect(storage.read(RENAMED_WAM_PATH)?.vendor).toEqual({}); // the tag is gone, nothing else was in `vendor`
    });

    it('a tag that cannot be taken off (somebody changed `vendor` meanwhile) does not fail the rename and is left as it is', async () => {
      // Right before the careful patch that removes the tag, somebody else changes `vendor`, so that patch is refused.
      storage.hooks.beforeRequest = (call) => {
        if (call.method === 'PATCH' && call.path === RENAMED_WAM_PATH) {
          storage.hooks.beforeRequest = undefined;
          storage.editorEdit(RENAMED_WAM_PATH, (wam) => {
            wam.vendor = { ...(wam.vendor as object), access: 'members' };
          });
        }
      };
      expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(200);
      expect(storage.read(RENAMED_WAM_PATH)?.vendor).toMatchObject({ access: 'members', universeRenameCopy: { roomId: 'room-1' } });
    });

    it('an edit that lands in the copy right before the refresh is kept (the refresh is one atomic patch)', async () => {
      db.room.update.mockRejectedValueOnce(new Error('database down'));
      await save({ slug: 'lounge-two', mapUrl: OLD_MAP });
      storage.editorEdit(WAM_PATH, (wam) => {
        Object.assign(wam.entities, chair('chair-new'));
      });
      storage.hooks.beforeRequest = (call) => {
        if (call.method === 'PATCH' && call.path === RENAMED_WAM_PATH) {
          storage.hooks.beforeRequest = undefined;
          storage.editorEdit(RENAMED_WAM_PATH, (wam) => {
            Object.assign(wam.entities, chair('chair-last-second'));
          });
        }
      };
      expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(409);
      expect(Object.keys(storage.read(RENAMED_WAM_PATH)?.entities ?? {}).sort()).toEqual(['chair-1', 'chair-last-second']);
    });

    it('a retry after the editor removed the LAST item from the old room empties the untouched copy too (GPT re-read)', async () => {
      db.room.update.mockRejectedValueOnce(new Error('database down'));
      await save({ slug: 'lounge-two', mapUrl: OLD_MAP });
      expect(Object.keys(storage.read(RENAMED_WAM_PATH)?.entities ?? {})).toEqual(['chair-1']);
      storage.editorEdit(WAM_PATH, (wam) => {
        wam.entities = {};
        wam.areas = [];
      });
      expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(200);
      expect(storage.read(RENAMED_WAM_PATH)?.entities).toEqual({});
      expect(storage.read(RENAMED_WAM_PATH)?.areas).toEqual([]);
    });

    it('an empty old room does not erase a copy somebody has edited, and refuses to rename onto unrelated furniture', async () => {
      db.room.update.mockRejectedValueOnce(new Error('database down'));
      await save({ slug: 'lounge-two', mapUrl: OLD_MAP });
      storage.editorEdit(RENAMED_WAM_PATH, (wam) => {
        Object.assign(wam.entities, chair('lamp-theirs'));
      });
      storage.editorEdit(WAM_PATH, (wam) => {
        wam.entities = {};
        wam.areas = [];
      });
      expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(409);
      expect(Object.keys(storage.read(RENAMED_WAM_PATH)?.entities ?? {}).sort()).toEqual(['chair-1', 'lamp-theirs']);

      // Unrelated furniture (no tag at all) at the new address, empty old room: refused too.
      storage = fakeMapStorage({
        [WAM_PATH]: { ...furnished(), entities: {}, areas: [] },
        [RENAMED_WAM_PATH]: { ...furnished(), entities: chair('lamp-old') },
      });
      global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
      expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(409);
      expect(storage.writes()).toEqual([]);
    });

    it('an empty old room and no file at the new address: nothing is copied (the new room just gets its usual fresh overlay)', async () => {
      storage = fakeMapStorage({ [WAM_PATH]: { ...furnished(), entities: {}, areas: [] } });
      global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
      expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(200);
      expect(storage.writes().every((call) => call.path === RENAMED_WAM_PATH && call.method === 'PUT')).toBe(true);
      expect(storage.read(RENAMED_WAM_PATH)).toMatchObject({ entities: {}, areas: [] });
      // A fresh overlay, not a copy of the old empty file: a copy would carry the rename tag in `vendor`.
      expect(storage.read(RENAMED_WAM_PATH)?.vendor).toBeUndefined();
      expect(storage.createOnlyPuts).toEqual([RENAMED_WAM_PATH]);
    });

    it('an old room with no overlay at all can not be renamed onto an address that still holds furniture (Opus L1)', async () => {
      storage = fakeMapStorage({ [RENAMED_WAM_PATH]: { ...furnished(), entities: chair('lamp-left-behind') } });
      global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
      expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(409);
      expect(db.room.update).not.toHaveBeenCalled();
      expect(storage.writes()).toEqual([]);
    });

    it('conservative on purpose: when the old overlay is gone from storage, even an untouched copy of it at the new address is refused (409), not finished', async () => {
      db.room.update.mockRejectedValueOnce(new Error('database down'));
      await save({ slug: 'lounge-two', mapUrl: OLD_MAP }); // first try copies the items to the new address
      storage = fakeMapStorage({ [RENAMED_WAM_PATH]: storage.read(RENAMED_WAM_PATH) }); // the old file has vanished
      global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
      expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(409);
      expect(storage.writes()).toEqual([]);
    });

    it('an old room with no overlay can be renamed onto an empty overlay or onto nothing; no copy is made', async () => {
      storage = fakeMapStorage({ [RENAMED_WAM_PATH]: { ...furnished(), entities: {}, areas: [] } });
      global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
      expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(200);
      expect(storage.writes()).toEqual([]);

      storage = fakeMapStorage();
      global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
      expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(200);
      expect(storage.writes().every((call) => call.method === 'PUT' && call.path === RENAMED_WAM_PATH)).toBe(true);
    });

    it('an empty old room and an EMPTY overlay at the new address: nothing is written', async () => {
      storage = fakeMapStorage({
        [WAM_PATH]: { ...furnished(), entities: {}, areas: [] },
        [RENAMED_WAM_PATH]: { ...furnished(), entities: {}, areas: [] },
      });
      global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
      expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(200);
      expect(storage.writes()).toEqual([]);
    });

    it('the tag sits in the vendor field next to whatever was there, is taken off again and nothing else about the file changes', async () => {
      storage = fakeMapStorage({ [WAM_PATH]: { ...furnished(), vendor: { access: 'members' } } });
      global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
      expect((await save({ slug: 'lounge-two', mapUrl: OLD_MAP })).status).toBe(200);
      // The tag is only there while the new name is not saved; what was in `vendor` before stays.
      expect(storage.read(RENAMED_WAM_PATH)?.vendor).toEqual({ access: 'members' });
      expect(storage.read(WAM_PATH)?.vendor).toEqual({ access: 'members' }); // the old file is untouched
    });
  });

  it('an older map-storage that ignores the header is still safe: the lock keeps a slow creator from being overwritten late', async () => {
    storage = fakeMapStorage({}, { honoursCreateOnly: false });
    global.fetch = jest.fn(storage.handler) as unknown as typeof fetch;
    storage.hooks.slow = async () => {
      storage.hooks.slow = undefined;
      await new Promise((resolve) => setTimeout(resolve, 150));
    };
    const first = ensureWamFile(createArgs(WAM_PATH));
    const second = ensureWamFile(createArgs(WAM_PATH));
    expect(await first).toBe('created');
    storage.editorEdit(WAM_PATH, (wam) => {
      wam.entities['chair-8'] = { x: 2, y: 2, prefabRef: { collectionName: 'FurnitureCollection', id: 'chair' } };
    });
    expect(await second).toBe('present');
    expect(storage.landed).toEqual([`PUT ${WAM_PATH}`]);
    expect(Object.keys(storage.read(WAM_PATH)?.entities ?? {})).toEqual(['chair-8']);
  });
});
