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
// A file whose read fails once its link is no longer the one given: the change went in, the confirmation did not.
let breakReadBack: string | null = null;
let breakReadBackOn = '';
let storageReady = true;
jest.mock('@/lib/map-storage', () => ({
  ...jest.requireActual('@/lib/map-storage'),
  storageKeepsEdits: jest.fn(async () => storageReady),
  checkWamExistsDirect: jest.fn(async (_storage: string, path: string) => files.has(path)),
  // As a real read does: parsed afresh, with this realm’s own objects.
  readStoredWam: jest.fn(async (url: string) => {
    if (!files.has(pathOf(url))) throw new Error('Map confirmation failed (HTTP 404)');
    if (breakReadBack === pathOf(url) && files.get(pathOf(url))?.mapUrl !== breakReadBackOn) throw new Error('Map confirmation failed (HTTP 503)');
    return JSON.parse(JSON.stringify(files.get(pathOf(url))));
  }),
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
    // Written down before anything changed: an Orbit that stops here goes on, or is turned around.
    expect(await lib.moveRecord()).toMatchObject({ state: 'moving', rooms: expect.arrayContaining(['r1', 'r2']) });
  });

  it('puts the file back when the change went in and could not be confirmed', async () => {
    publish();
    breakReadBack = wam('visited');
    breakReadBackOn = OLD;
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await lib.moveOldMapRooms(sha())).toEqual({ done: false, why: '1 of 1 rooms could not be moved' });
    breakReadBack = null;
    expect((await roomMaps()).visited).toBe(OLD);
    expect(files.get(wam('visited'))).toMatchObject({ mapUrl: OLD, areas: [{ id: 'kept' }] });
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

  it('picks up a room that was being made while the move ran, and no room pointed back by hand', async () => {
    publish();
    await (db as Throwaway).client.query(`
      INSERT INTO rooms (id, world_id, slug, name, map_url, template_map_id, updated_at) VALUES ('r5', 'w', 'late', 'Late', '${OLD}', 'std', now());
      UPDATE rooms SET map_url = '${OLD}' WHERE id = 'r2';
    `);
    expect(await lib.moveOldMapRooms(sha())).toEqual({ done: true, rooms: 1 });
    expect(await roomMaps()).toMatchObject({ late: OWN, new: OLD });
    expect(await lib.moveRecord()).toMatchObject({ state: 'moved', rooms: expect.arrayContaining(['r5']) });
    await (db as Throwaway).client.query(`UPDATE rooms SET map_url = '${OWN}' WHERE id = 'r2'; DELETE FROM rooms WHERE id = 'r5'`);
  });

  it('keeps a late room on the list until it has really moved, also across a restart', async () => {
    publish();
    await (db as Throwaway).client.query(`
      INSERT INTO rooms (id, world_id, slug, name, map_url, template_map_id, updated_at) VALUES ('r6', 'w', 'slow', 'Slow', '${OLD}', 'std', now());
    `);
    files.set(wam('slow'), { mapUrl: OLD, areas: [] });
    breakFile = wam('slow');
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await lib.moveOldMapRooms(sha())).toEqual({ done: false, why: '1 of 1 rooms could not be moved' });
    expect(await lib.moveRecord()).toMatchObject({ state: 'moved', pending: ['r6'] });
    breakFile = null;
    // As a fresh server would: nothing is kept but the record.
    expect(await lib.moveOldMapRooms(sha())).toEqual({ done: true, rooms: 1 });
    expect(await roomMaps()).toMatchObject({ slow: OWN });
    expect(files.get(wam('slow'))).toMatchObject({ mapUrl: OWN });
    expect(await lib.moveRecord()).toMatchObject({ state: 'moved', pending: [] });
    await (db as Throwaway).client.query(`DELETE FROM rooms WHERE id = 'r6'`);
  });

  it('is not done while a room renamed as it was being switched is still to move', async () => {
    publish();
    await (db as Throwaway).client.query(`
      INSERT INTO rooms (id, world_id, slug, name, map_url, template_map_id, updated_at) VALUES ('r8', 'w', 'renaming', 'Renaming', '${OLD}', 'std', now());
      UPDATE app_settings SET value = jsonb_set(jsonb_set(jsonb_set(value::jsonb, '{rooms}', (value::jsonb->'rooms') || '"r8"'), '{pending}', '["r8"]'), '{movedAt}', '"2026-01-01T00:00:00.000Z"') WHERE key = 'old-map-move';
      -- Renamed again each time the move writes its record, so each switch misses it.
      CREATE FUNCTION rename_r8() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE rooms SET slug = slug || 'x' WHERE id = 'r8' AND map_url = '${OLD}'; RETURN NEW; END $$;
      CREATE TRIGGER rename_r8 AFTER UPDATE ON app_settings FOR EACH ROW EXECUTE FUNCTION rename_r8();
    `);
    expect(await lib.moveOldMapRooms(sha())).toEqual({ done: false, why: '1 rooms are still to move' });
    expect((await lib.moveRecord())?.pending).toEqual(['r8']);
    await (db as Throwaway).client.query(`DROP TRIGGER rename_r8 ON app_settings; DROP FUNCTION rename_r8()`);
    const slug = (await rows(`SELECT slug FROM rooms WHERE id = 'r8'`))[0].slug as string;
    files.set(wam(slug), { mapUrl: OLD, areas: [{ id: 'saved' }] });
    expect(await lib.moveOldMapRooms(sha())).toEqual({ done: true, rooms: 1 });
    expect(files.get(wam(slug))).toMatchObject({ mapUrl: OWN, areas: [{ id: 'saved' }] });
    expect((await lib.moveRecord())?.pending).toEqual([]);
    await (db as Throwaway).client.query(`DELETE FROM rooms WHERE id = 'r8'`);
  });

  it('looks once more after the move, for a room that reached the database after it', async () => {
    publish();
    await (db as Throwaway).client.query(`
      DELETE FROM app_settings WHERE key = 'old-map-move';
      UPDATE rooms SET map_url = '${OLD}' WHERE id IN ('r1', 'r2');
      UPDATE room_template_maps SET map_url = '${OLD}' WHERE id IN ('std', 'lounge');
    `);
    files.set(wam('visited'), { mapUrl: OLD, areas: [{ id: 'kept' }] });
    const scheduled: { run: () => void; ms: number }[] = [];
    const real = global.setTimeout;
    const timer = jest.spyOn(global, 'setTimeout');
    timer.mockImplementation(((run: () => void, ms: number) => {
      // Only the move's own waits are held; the database keeps its timers.
      if (ms < 40_000) return real(run, ms);
      scheduled.push({ run, ms });
      return { unref: () => undefined };
    }) as unknown as typeof setTimeout);
    const until = async (done: () => Promise<boolean> | boolean) => {
      for (let i = 0; i < 100 && !(await done()); i += 1) await new Promise((resolve) => real(resolve, 50));
    };
    try {
      lib.startOldMapMove(sha());
      await until(() => scheduled.length === 1);
      expect(scheduled[0].ms).toBeGreaterThan(55_000);
      expect(scheduled[0].ms).toBeLessThanOrEqual(65_000);
      await (db as Throwaway).client.query(`
        INSERT INTO rooms (id, world_id, slug, name, map_url, template_map_id, updated_at) VALUES ('r7', 'w', 'after', 'After', '${OLD}', 'std', now());
      `);
      scheduled[0].run();
      await until(async () => (await roomMaps()).after === OWN);
      expect((await roomMaps()).after).toBe(OWN);
    } finally {
      timer.mockRestore();
    }
    await (db as Throwaway).client.query(`DELETE FROM rooms WHERE id = 'r7'`);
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

  it('takes turns: a way back taken while another server is moving rooms is not undone by it', async () => {
    publish();
    await (db as Throwaway).client.query(`
      DELETE FROM app_settings WHERE key = 'old-map-move';
      UPDATE rooms SET map_url = '${OLD}' WHERE id IN ('r1', 'r2');
      UPDATE room_template_maps SET map_url = '${OLD}' WHERE id IN ('std', 'lounge');
    `);
    files.set(wam('visited'), { mapUrl: OLD, areas: [{ id: 'kept' }] });
    const [first, second] = await Promise.all([lib.moveOldMapRooms(sha()), lib.moveOldMapRooms(sha())]);
    expect([first.done, second.done]).toEqual([true, true]);
    expect((first.done ? first.rooms : 0) + (second.done ? second.rooms : 0)).toBe(2);
    expect(await lib.moveRecord()).toMatchObject({ state: 'moved' });

    await (db as Throwaway).client.query(`
      DELETE FROM app_settings WHERE key = 'old-map-move';
      UPDATE rooms SET map_url = '${OLD}' WHERE id IN ('r1', 'r2');
      UPDATE room_template_maps SET map_url = '${OLD}' WHERE id IN ('std', 'lounge');
    `);
    files.set(wam('visited'), { mapUrl: OLD, areas: [{ id: 'kept' }] });
    const patch = (await import('@/lib/map-storage')).patchWamMapUrl as jest.Mock;
    const real = patch.getMockImplementation() as (...args: unknown[]) => Promise<boolean>;
    let back: Promise<unknown> | undefined;
    // The way back is asked for while the first room is still being switched.
    patch.mockImplementationOnce(async (...args: unknown[]) => {
      back = lib.moveOldMapRoomsBack();
      await new Promise((resolve) => setTimeout(resolve, 200));
      return real(...args);
    });
    await lib.moveOldMapRooms(sha());
    await back;
    expect(await roomMaps()).toMatchObject({ visited: OLD, new: OLD });
    expect(files.get(wam('visited'))).toMatchObject({ mapUrl: OLD, areas: [{ id: 'kept' }] });
    expect(await lib.moveRecord()).toMatchObject({ state: 'back' });
  });

  const startOver = () => (db as Throwaway).client.query(`
    DELETE FROM app_settings WHERE key = 'old-map-move';
    UPDATE rooms SET map_url = '${OLD}' WHERE id IN ('r1', 'r2');
    UPDATE room_template_maps SET map_url = '${OLD}' WHERE id IN ('std', 'lounge');
  `);

  it('puts right a file left on the copy by a server that stopped mid-switch, before saying it is back', async () => {
    publish();
    await startOver();
    // As the server left it: written down, the file changed, the row's change never committed.
    await (db as Throwaway).client.query(`
      INSERT INTO app_settings (key, value, updated_at) VALUES ('old-map-move',
        '{"state":"moving","since":"2026-12-29T00:00:00.000Z","at":"2026-12-29T00:00:00.000Z","rooms":["r1"],"pending":["r1"]}', now());
    `);
    files.set(wam('visited'), { mapUrl: OWN, areas: [{ id: 'kept' }] });
    expect(await lib.moveOldMapRoomsBack()).toEqual({ done: true, rooms: 0 });
    expect((await roomMaps()).visited).toBe(OLD);
    expect(files.get(wam('visited'))).toMatchObject({ mapUrl: OLD, areas: [{ id: 'kept' }] });
    expect(await lib.moveRecord()).toMatchObject({ state: 'back' });
  });

  it('takes back a room renamed while it was being switched back', async () => {
    publish();
    await startOver();
    files.set(wam('visited'), { mapUrl: OLD, areas: [] });
    files.set(wam('new'), { mapUrl: OLD, areas: [] });
    expect(await lib.moveOldMapRooms(sha())).toEqual({ done: true, rooms: 2 });
    const patch = (await import('@/lib/map-storage')).patchWamMapUrl as jest.Mock;
    const real = patch.getMockImplementation() as (...args: unknown[]) => Promise<boolean>;
    // While the first is being switched, the owner of the other renames it, keeping its file where it is.
    patch.mockImplementationOnce(async (...args: unknown[]) => {
      const other = args[1] === wam('visited') ? 'r2' : 'r1';
      await (db as Throwaway).client.query(`UPDATE rooms SET slug = slug || '-renamed' WHERE id = '${other}'`);
      return real(...args);
    });
    expect(await lib.moveOldMapRoomsBack()).toMatchObject({ done: true });
    expect((await rows(`SELECT DISTINCT map_url FROM rooms WHERE id IN ('r1', 'r2')`))).toEqual([{ map_url: OLD }]);
    await (db as Throwaway).client.query(`UPDATE rooms SET slug = replace(slug, '-renamed', '') WHERE id IN ('r1', 'r2')`);
  });

  it('checks map storage again for a room that appears after the first look found none', async () => {
    publish();
    await startOver();
    await (db as Throwaway).client.query(`UPDATE rooms SET map_url = 'https://maps.example.com/other.tmj' WHERE id IN ('r1', 'r2')`);
    const fetching = global.fetch;
    let made = false;
    global.fetch = jest.fn(async (url: string) => {
      if (!made) {
        made = true;
        await (db as Throwaway).client.query(`INSERT INTO rooms (id, world_id, slug, name, map_url, template_map_id, updated_at) VALUES ('r8', 'w', 'between', 'Between', '${OLD}', 'std', now())`);
      }
      return fetching(url);
    }) as unknown as typeof fetch;
    storageReady = false;
    const result = await lib.moveOldMapRooms(sha());
    storageReady = true;
    global.fetch = fetching;
    expect(result).toEqual({ done: false, why: expect.stringContaining('map storage does not yet keep') });
    expect((await roomMaps()).between).toBe(OLD);
  });
});
