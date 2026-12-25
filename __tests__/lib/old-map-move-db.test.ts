/**
 * @jest-environment node
 *
 * The rooms of the old outside map onto our own copy, and back, on a real database with map storage and the two hosts
 * stood in for. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL whose user may create databases.
 */
import { createHash } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { createThrowaway, deploy, dropThrowaway, type Throwaway } from '../helpers/migration-upgrade';

const run = process.env.ROLES_DB_TEST === 'yes' && process.env.DATABASE_URL ? describe : describe.skip;

jest.setTimeout(600_000);
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn(), captureMessage: jest.fn() }));

const OLD = 'https://bozbyte.github.io/boz-test/space.tmj';
const OWN = 'https://bawes-universe.github.io/universe-maps/templates/green-ring/space.tmj';
const COPY = JSON.stringify({ tilesets: [{ image: 'a.png' }], properties: [{ name: 'script', value: 'assets/main.js' }] });

// Room files in map storage, by path.
const files = new Map<string, Record<string, unknown>>();
const pathOf = (url: string) => new URL(url).pathname.slice(1);
let breakFile: string | null = null;
let storageReady = true;
jest.mock('@/lib/map-storage', () => ({
  ...jest.requireActual('@/lib/map-storage'),
  storageKeepsEdits: jest.fn(async () => storageReady),
  checkWamExistsDirect: jest.fn(async (_storage: string, path: string) => files.has(path)),
  // As a real read does: parsed afresh, with this realm’s own objects.
  readStoredWam: jest.fn(async (url: string) => (files.has(pathOf(url)) ? JSON.parse(JSON.stringify(files.get(pathOf(url)))) : undefined)),
  patchWamMapUrl: jest.fn(async (_storage: string, path: string, mapUrl: string) => {
    if (!files.has(path)) return false;
    if (path === breakFile) throw new Error('storage is down');
    // Map storage adds an empty list of its own to a file that had none.
    files.set(path, { vendor: {}, ...files.get(path), mapUrl });
    return true;
  }),
}));

run('moving the rooms off the outside map', () => {
  let db: Throwaway | undefined;
  let lib: typeof import('@/lib/old-map-move');
  let prisma: PrismaClient;
  let pool: Pool;
  const served = new Map<string, string>();
  const rows = async (sql: string) => (await (db as Throwaway).client.query(sql)).rows;
  const roomMaps = async () => Object.fromEntries((await rows('SELECT slug, map_url FROM rooms ORDER BY slug')).map((row) => [row.slug, row.map_url]));
  const wam = (room: string) => `play.example.com/bawes/hq/${room}/map.wam`;

  beforeAll(async () => {
    db = await createThrowaway('old_map_move');
    expect(deploy(db).status).toBe(0);
    await db.client.query(`
      INSERT INTO users (id, uuid, updated_at) VALUES ('u', 'u', now());
      INSERT INTO universes (id, slug, name, owner_id, updated_at) VALUES ('uni', 'bawes', 'BAWES', 'u', now());
      INSERT INTO worlds (id, universe_id, slug, name, updated_at) VALUES ('w', 'uni', 'hq', 'HQ', now());
      INSERT INTO room_template_categories (id, slug, name, updated_at) VALUES ('c', 'c', 'C', now());
      INSERT INTO room_templates (id, category_id, slug, name, updated_at) VALUES ('work', 'c', 'work-room', 'Work', now()),
        ('social', 'c', 'social-room', 'Social', now());
      INSERT INTO room_template_maps (id, template_id, slug, name, map_url, is_active, updated_at) VALUES
        ('std', 'work', 'standard', 'Green ring in space', '${OLD}', false, now()),
        ('lounge', 'social', 'lounge', 'Green ring in space', '${OLD}', false, now());
      INSERT INTO rooms (id, world_id, slug, name, map_url, template_map_id, updated_at) VALUES
        ('r1', 'w', 'visited', 'Visited', '${OLD}', 'std', now()),
        ('r2', 'w', 'new', 'Never visited', '${OLD}', 'lounge', now()),
        ('r3', 'w', 'mine', 'Given another map', 'https://maps.example.com/mine.tmj', 'std', now()),
        ('r4', 'w', 'typed', 'Typed the address', '${OLD}', NULL, now());
    `);
    // Its own pool, so that it can be closed before the database is dropped.
    pool = new Pool({ connectionString: db.url });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
    process.env.PUBLIC_MAP_STORAGE_URL = 'https://storage.example.com';
    process.env.MAP_STORAGE_API_TOKEN = 'token';
    process.env.PLAY_URL = 'https://play.example.com';
    jest.doMock('@/lib/db', () => ({ prisma }));
    lib = await import('@/lib/old-map-move');
    global.fetch = jest.fn(async (url: string) => {
      const body = served.get(url);
      return { ok: body !== undefined, arrayBuffer: async () => Buffer.from(body ?? '') };
    }) as unknown as typeof fetch;
  });
  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await dropThrowaway(db);
  });

  it('moves nothing until the reviewed copy is published whole', async () => {
    files.set(wam('visited'), { mapUrl: OLD, areas: [{ id: 'kept' }] });
    expect(await lib.moveOldMapRooms()).toEqual({ done: false, why: 'the copy is not published yet' });
    served.set(OWN, COPY);
    expect(await lib.moveOldMapRooms()).toEqual({ done: false, why: 'the file at the copy’s address is not the reviewed copy' });
    expect((await roomMaps()).visited).toBe(OLD);
  });

  const sha = () => createHash('sha256').update(COPY).digest('hex');
  const publish = () => {
    served.set(OWN, COPY);
    for (const name of ['a.png', 'assets/main.js']) {
      served.set(new URL(name, OWN).href, name);
      served.set(new URL(name, OLD).href, name);
    }
  };

  it('waits while a picture differs from the old one', async () => {
    publish();
    served.set(new URL('a.png', OWN).href, 'another picture');
    expect(await lib.moveOldMapRooms(sha())).toEqual({ done: false, why: 'a.png differs from the old map’s' });
    served.delete(new URL('a.png', OWN).href);
    expect(await lib.moveOldMapRooms(sha())).toEqual({ done: false, why: 'a.png does not load from the copy' });
  });

  it('waits until map storage keeps unsaved edits through a map switch', async () => {
    publish();
    storageReady = false;
    const result = await lib.moveOldMapRooms(sha());
    storageReady = true;
    expect(result).toEqual({ done: false, why: expect.stringContaining('map storage does not yet keep unsaved edits') });
    expect(await roomMaps()).toMatchObject({ visited: OLD, new: OLD });
    expect(files.get(wam('visited'))).toEqual({ mapUrl: OLD, areas: [{ id: 'kept' }] });
  });

  it('leaves a room on the old map when its file cannot be changed, and tries the rest', async () => {
    publish();
    breakFile = wam('visited');
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await lib.moveOldMapRooms(sha())).toEqual({ done: false, why: '1 of 2 rooms could not be moved' });
    breakFile = null;
    expect(await roomMaps()).toMatchObject({ visited: OLD, new: OWN });
    expect(files.get(wam('visited'))).toEqual({ mapUrl: OLD, areas: [{ id: 'kept' }] });
    expect(await lib.moveRecord()).toBeNull();
  });

  it('moves the rooms made from the old entries, changing only the link in each room’s file', async () => {
    publish();
    expect(await lib.moveOldMapRooms(sha())).toEqual({ done: true, rooms: 1 });
    expect(await roomMaps()).toEqual({ visited: OWN, new: OWN, mine: 'https://maps.example.com/mine.tmj', typed: OLD });
    expect(files.get(wam('visited'))).toEqual({ mapUrl: OWN, areas: [{ id: 'kept' }], vendor: {} });
    expect(files.has(wam('new'))).toBe(false);
    expect((await rows(`SELECT DISTINCT map_url FROM room_template_maps WHERE id IN ('std', 'lounge')`))).toEqual([{ map_url: OWN }]);
    expect((await lib.moveRecord())?.rooms.sort()).toEqual(['r1', 'r2']);
    expect(await lib.moveOldMapRooms(sha())).toEqual({ done: true, rooms: 0 });
  });

  it('moves them back, and keeps them there', async () => {
    publish();
    // Not onto a map storage that would drop unsaved edits, as after a game rollback.
    storageReady = false;
    expect(await lib.moveOldMapRoomsBack()).toEqual({ done: false, why: expect.stringContaining('map storage does not yet keep') });
    storageReady = true;
    expect(await roomMaps()).toMatchObject({ visited: OWN, new: OWN });
    // One room that will not go does not keep the other on the copy, and the way back can be taken again.
    breakFile = wam('visited');
    expect(await lib.moveOldMapRoomsBack()).toEqual({ done: false, why: '1 of 2 rooms could not be moved back', moved: 1 });
    breakFile = null;
    expect(await roomMaps()).toMatchObject({ visited: OWN, new: OLD });
    expect(await lib.moveOldMapRoomsBack()).toEqual({ done: true, rooms: 1 });
    expect(await roomMaps()).toMatchObject({ visited: OLD, new: OLD });
    expect(files.get(wam('visited'))).toEqual({ mapUrl: OLD, areas: [{ id: 'kept' }], vendor: {} });
    expect(await lib.moveOldMapRooms(sha())).toEqual({ done: true, rooms: 0 });
    expect(await roomMaps()).toMatchObject({ visited: OLD, new: OLD });
    expect(await lib.moveOldMapRoomsBack()).toEqual({ done: false, why: 'there is nothing to move back' });
  });
});
