import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { publishedQuery } from '@/lib/brick-page/work';
import { receipt } from '@/lib/brick-thanks/service';

jest.mock('@/lib/db', () => ({ prisma: {} }));
jest.mock('@/lib/brick-page/access', () => ({}));
jest.mock('@/lib/discover', () => ({ MAX_COPY_DEPTH: 100 }));
jest.mock('@/lib/artifact-service', () => ({}));
jest.mock('@/lib/library-service', () => ({}));
jest.mock('@/lib/artifact-picture', () => ({}));
jest.mock('@/lib/artifact-storage', () => ({}));
jest.mock('@/lib/artifacts', () => ({}));

// PGlite loads its WASM with a dynamic import. Run it in Node's own module loader, so
// the repository's normal Jest command needs no VM flags. Every query here is serial.
const worker = new Worker(`
  const { parentPort } = require('node:worker_threads');
  const { PGlite } = require('@electric-sql/pglite');
  const db = new PGlite();
  parentPort.on('message', async ({ method, args }) => {
    try { parentPort.postMessage({ result: await db[method](...args) }); }
    catch (error) { parentPort.postMessage({ error: error.message }); }
  });
`, { eval: true });

function call(method: string, ...args: unknown[]) {
  return new Promise<{ rows: unknown[]; affectedRows: number }>((resolve, reject) => {
    worker.once('error', reject);
    worker.once('message', message => {
      worker.off('error', reject);
      if (message.error) reject(new Error(message.error));
      else resolve(message.result);
    });
    worker.postMessage({ method, args });
  });
}
const db = {
  exec: (sql: string) => call('exec', sql),
  query: (sql: string, params: unknown[] = []) => call('query', sql, params),
  close: async () => { await worker.terminate(); },
};
const delivered = { artifactId: 'public', version: 1, chatId: 'river-chat', botId: 'scout', roomId: 'thread' };
const read = async (viewer = 'river') => {
  const sql = publishedQuery('scout', viewer, new Date());
  return (await db.query(sql.text, sql.values)).rows;
};
const deliver = async (event = delivered) => {
  const sql = receipt(event);
  return (await db.query(sql.text, sql.values)).affectedRows;
};

beforeAll(async () => {
  await db.exec(`
    CREATE TABLE users(id text PRIMARY KEY, matrix_chat_id text, is_guest boolean DEFAULT false);
    CREATE TABLE bots(id text PRIMARY KEY, owner_id text, room_id text, deleted_at timestamp);
    CREATE TABLE artifacts(id text PRIMARY KEY, kind text DEFAULT 'page', maker_bot_id text DEFAULT 'scout', owner_id text DEFAULT 'river',
      open_scope text DEFAULT 'public', published_at timestamp DEFAULT now(), published_version integer DEFAULT 1,
      title text DEFAULT 'private draft', copied_from_id text, copy_ancestors text[] DEFAULT '{}',
      expires_at timestamp, chat_kind text DEFAULT 'dm', chat_ref text DEFAULT 'thread');
    CREATE TABLE artifact_versions(artifact_id text, number integer, title text, file_key text, asked_by_id text DEFAULT 'river');
    CREATE TABLE player_blocks(blocker_id text, blocked_id text);
    CREATE TABLE bans(user_id text, is_active boolean, expires_at timestamp, universe_id text, world_id text);
    CREATE TABLE discover_items(artifact_id text, universe_hold text);
    CREATE TABLE discover_holds(kind text, key text, released_at timestamp);
    ALTER TABLE artifacts ADD COLUMN published_title text;
  `);
  await db.exec(readFileSync('prisma/migrations/20270104100000_brick_pages_and_thanks/migration.sql', 'utf8'));
}, 30000);
beforeEach(async () => {
  await db.exec(`
    TRUNCATE users, bots, artifacts, artifact_versions, bans, discover_items, discover_holds, player_blocks CASCADE;
    INSERT INTO users VALUES ('river','river-chat'),('sky','sky-chat'),('fern','fern-chat');
    INSERT INTO bots VALUES ('scout','sky');
    INSERT INTO artifacts (id, open_scope) VALUES
      ('private','me'),('chat','chat'),('link','link'),('link-published','link'),('unpublished','public'),
      ('expired','public'),('held','public'),('copy','public'),('older-copy','public'),('moderated','public'),
      ('cycle','public'),('public','public');
    UPDATE artifacts SET published_version = NULL, published_at = NULL WHERE id IN ('link','unpublished');
    UPDATE artifacts SET expires_at = now() - interval '1 minute' WHERE id = 'expired';
    UPDATE artifacts SET copy_ancestors = ARRAY['held'] WHERE id = 'copy';
    UPDATE artifacts SET copied_from_id = 'held' WHERE id = 'older-copy';
    UPDATE artifacts SET copied_from_id = 'cycle' WHERE id = 'cycle';
    INSERT INTO discover_items VALUES ('moderated','pending');
    INSERT INTO discover_holds VALUES ('artifact','held',NULL);
    INSERT INTO artifact_versions(artifact_id,number,title,file_key)
      SELECT id, 1, 'published', 'snapshot' FROM artifacts;
    INSERT INTO artifact_versions VALUES ('public',2,'private draft','draft','river');
  `);
});
afterAll(async () => { await db.close(); });

test('only public, current, unexpired, unheld publications count, with their own version picture key', async () => {
  expect(await read()).toEqual([{ id: 'public', version: 1, title: 'published', kind: 'page', fileKey: 'snapshot' }]);
  await db.exec("INSERT INTO player_blocks VALUES ('river','fern')");
  expect(await read('fern')).toEqual([]);
  expect(await read()).toHaveLength(1);
  await db.exec("INSERT INTO bans VALUES ('river',true,NULL,NULL,NULL)");
  expect(await read()).toEqual([]);
});

test.each(["open_scope='link'", "open_scope='me'", 'published_version=NULL', 'published_at=NULL'])(
  'the next read drops the title and picture on %s', async mutation => {
    expect(await read()).toHaveLength(1);
    await db.exec("UPDATE artifacts SET " + mutation + " WHERE id='public'");
    expect(await read()).toEqual([]);
  },
);

test('only a delivered direct request by its distinct visitor makes one receipt, with cascading deletion', async () => {
  expect(await deliver({ ...delivered, roomId: 'elsewhere' })).toBe(0);
  expect(await deliver({ ...delivered, chatId: 'fern-chat' })).toBe(0);
  await db.exec("UPDATE bots SET owner_id='river'");
  expect(await deliver()).toBe(0);
  await db.exec("UPDATE bots SET owner_id='sky'");
  expect(await deliver()).toBe(1);
  expect(await deliver()).toBe(0);
  await db.exec("DELETE FROM users WHERE id='river'");
  expect((await db.query('SELECT * FROM brick_help')).rows).toEqual([]);
});
