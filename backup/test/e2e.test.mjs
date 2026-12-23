// The whole job against real programs: a throwaway Postgres and Redis, folders standing in for buckets, and a
// stand-in for Orbit and Sentry. Needs psql, pg_dump, restic, rclone and redis-server: run it in the image.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from '../exec.mjs';
import { scratchServer } from '../postgres.mjs';
import { dueNow } from '../schedule.mjs';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const major = Number(process.env.TEST_PG_MAJOR || 16);

const SCHEMA = `
  CREATE TABLE users (id int PRIMARY KEY, name text);
  CREATE TABLE posts (id int PRIMARY KEY, user_id int REFERENCES users(id), body text);
  CREATE TABLE members (world text, user_id int REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY (world, user_id));
  CREATE TABLE "Tricky Table" ("when" timestamptz, "a\\b" text, PRIMARY KEY ("when", "a\\b"));
  CREATE TABLE unique_only (code text UNIQUE, note text);
  CREATE TABLE no_key (line text);
  CREATE TABLE bots (id int PRIMARY KEY, room_id int, deleted_at timestamp, gone_at timestamp);
  INSERT INTO users VALUES (1,'kept'), (2,'leaves'), (3,'kept too');
  INSERT INTO posts VALUES (10,1,'kept'), (11,2,'deleted'), (12,1,'deleted');
  INSERT INTO members VALUES ('w',1), ('w',2);
  INSERT INTO "Tricky Table" VALUES ('2026-01-01 10:00+03', E'x\\ty\\nz\\\\'), ('2026-01-02 10:00+03', 'gone');
  INSERT INTO unique_only VALUES ('a','kept'), ('b','deleted');
  INSERT INTO no_key VALUES ('a');
  INSERT INTO bots VALUES (1, NULL, NULL, NULL), (2, NULL, NULL, NULL), (3, 7, NULL, NULL);
`;

const DELETE_SOME = `
  DELETE FROM posts WHERE id IN (11, 12);
  DELETE FROM users WHERE id = 2;
  DELETE FROM "Tricky Table" WHERE "a\\b" = 'gone';
  DELETE FROM unique_only WHERE code = 'b';
  DELETE FROM bots WHERE id IN (2, 3);
  INSERT INTO users VALUES (4, 'joined later');
`;

test('nightly run, deletions, restore', { timeout: 600_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'backup-test-'));
  const reports = [];
  const checkIns = [];
  const orbit = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    if (request.url === '/cron') checkIns.push(JSON.parse(body).status);
    else if (request.headers.authorization !== 'Bearer report-token-123') return response.writeHead(401).end();
    else if (request.url === '/api/backups/report') reports.push(JSON.parse(body));
    response.end(JSON.stringify({ hourUtc: 23, keepDaily: 7, keepWeekly: 4, keepMonthly: 6 }));
  });
  orbit.listen(0, '127.0.0.1');
  await once(orbit, 'listening');
  const redisPort = 6400 + Math.floor(Math.random() * 500);
  const redis = spawn('redis-server', ['--port', String(redisPort), '--save', '', '--dir', dir], { stdio: 'ignore' });
  t.after(async () => {
    redis.kill();
    orbit.close();
    await rm(dir, { recursive: true, force: true });
  });

  const maps = join(dir, 'maps');
  const uploads = join(dir, 'uploads');
  const put = async (path, text) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  };
  await put(join(maps, 'room', 'map.tmj'), 'map');
  await put(join(maps, 'old.png'), 'old picture');
  await put(join(uploads, 'a', 'photo one.jpg'), 'first version');
  await put(join(uploads, 'private.jpg'), 'delete me');
  const files = async (folder) => (await readdir(folder, { recursive: true, withFileTypes: true })).filter((e) => !e.isDirectory()).map((e) => e.name).sort();

  await scratchServer(major, async (urlOf) => {
    const sql = (database, query) => run('psql', [urlOf(database), '-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1', '-c', query]);
    const rows = async (database, query) => (await sql(database, query)).trim();
    await sql('postgres', 'CREATE DATABASE app');
    await sql('app', SCHEMA);
    await run('redis-cli', ['-p', String(redisPort), 'set', 'room', 'variables']).catch(async () => {
      await new Promise((done) => setTimeout(done, 1000));
      await run('redis-cli', ['-p', String(redisPort), 'set', 'room', 'variables']);
    });

    const address = `http://127.0.0.1:${orbit.address().port}`;
    const env = {
      BACKUP_NAME: 'test',
      // The password is not asked for on this server; it is here to see that it never gets out
      BACKUP_POSTGRES_APP: urlOf('app').replace('postgres@', 'postgres:database-password-123@') + '&schema=public',
      BACKUP_REDIS_ROOMS: `redis://127.0.0.1:${redisPort}`,
      BACKUP_DIR_MAPS: maps,
      BACKUP_BUCKET_UPLOADS: uploads,
      BACKUP_FILES_DEST: join(dir, 'copies'),
      BACKUP_STATE_DIR: join(dir, 'state'),
      RESTIC_REPOSITORY: join(dir, 'repository'),
      RESTIC_PASSWORD: 'repository-password-123',
      ORBIT_URL: address,
      BACKUP_REPORT_TOKEN: 'report-token-123',
      SENTRY_CRONS_URL: `${address}/cron`,
    };
    const node = (args, extra) => run('node', args, { env: { ...env, ...extra } });
    const listAgain = () => node(['--input-type=module', '-e', `import { readConfig } from '${app}/config.mjs'; import { exportDeletions } from '${app}/run.mjs'; const items = await exportDeletions(readConfig()); if (!items.every((i) => i.ok)) throw new Error(JSON.stringify(items));`]);

    await t.test('a full run copies everything, proves the database restores, and tells Orbit and Sentry', async () => {
      await node([join(app, 'main.mjs'), 'once']);
      const report = reports.at(-1);
      assert.equal(report.ok, true, JSON.stringify(report.items));
      assert.deepEqual(
        report.items.map((item) => `${item.kind}:${item.name}`),
        ['bucket:uploads', 'dir:maps', 'postgres:app', 'redis:rooms', 'deletions:uploads', 'deletions:maps', 'deletions:app', 'check:repository', 'prune:repository'],
      );
      assert.equal(report.items.find((item) => item.kind === 'postgres').tablesRestored, 7);
      assert.deepEqual(checkIns, ['in_progress', 'ok']);
    });

    await t.test('nothing readable is kept: names and contents are encrypted', async () => {
      const kept = await readdir(join(dir, 'copies'), { recursive: true });
      assert.ok(kept.length > 0);
      assert.ok(!kept.some((name) => name.includes('photo') || name.includes('private')), kept.join(' '));
    });

    const beforeDeleting = new Date().toISOString();
    await sql('app', DELETE_SOME);
    await rm(join(uploads, 'private.jpg'));
    await rm(join(maps, 'old.png'));
    await listAgain();

    await t.test('a restored database has no row that was deleted after the dump', async () => {
      await sql('postgres', 'CREATE DATABASE restored');
      const out = await node([join(app, 'restore.mjs'), 'database', 'app', urlOf('restored')]);
      assert.equal(await rows('restored', 'SELECT string_agg(id::text, \',\' ORDER BY id) FROM users'), '1,3');
      assert.equal(await rows('restored', 'SELECT string_agg(id::text, \',\' ORDER BY id) FROM posts'), '10');
      assert.equal(await rows('restored', 'SELECT count(*) FROM members'), '1');
      assert.equal(await rows('restored', 'SELECT count(*) FROM "Tricky Table"'), '1');
      assert.equal(await rows('restored', 'SELECT string_agg(code, \',\') FROM unique_only'), 'a');
      // A deleted Brick is left for Orbit's purge, marked as gone; a room's bot is simply removed
      assert.equal(await rows('restored', "SELECT string_agg(id::text || ':' || (gone_at IS NOT NULL), ',' ORDER BY id) FROM bots"), '1:false,2:true');
      assert.match(out, /Not covered \(no unique key\): public\.no_key/);
    });

    await t.test('a restore to before the deleting brings the rows back', async () => {
      await sql('postgres', 'CREATE DATABASE earlier');
      await node([join(app, 'restore.mjs'), 'database', 'app', urlOf('earlier'), '--until', beforeDeleting]);
      assert.equal(await rows('earlier', 'SELECT count(*) FROM users'), '3');
      assert.equal(await rows('earlier', 'SELECT count(*) FROM posts'), '3');
    });

    await t.test('a database that already holds something is left alone', async () => {
      await assert.rejects(node([join(app, 'restore.mjs'), 'database', 'app', urlOf('app')]), /not empty/);
    });

    await t.test('deleted files stay deleted, and an earlier time brings them back', async () => {
      await node([join(app, 'restore.mjs'), 'dir', 'maps', join(dir, 'maps-back')]);
      assert.deepEqual(await files(join(dir, 'maps-back')), ['map.tmj']);
      await node([join(app, 'restore.mjs'), 'bucket', 'uploads', join(dir, 'uploads-back')]);
      assert.deepEqual(await files(join(dir, 'uploads-back')), ['photo one.jpg']);

      // The next night moves the deleted file out of the current copy, and a change keeps the earlier version
      await put(join(uploads, 'a', 'photo one.jpg'), 'second, longer version');
      await node([join(app, 'main.mjs'), 'once']);
      await node([join(app, 'restore.mjs'), 'bucket', 'uploads', join(dir, 'uploads-now')]);
      assert.deepEqual(await files(join(dir, 'uploads-now')), ['photo one.jpg']);
      await node([join(app, 'restore.mjs'), 'bucket', 'uploads', join(dir, 'uploads-earlier'), '--until', beforeDeleting]);
      assert.deepEqual(await files(join(dir, 'uploads-earlier')), ['photo one.jpg', 'private.jpg']);
      assert.equal(await readFile(join(dir, 'uploads-earlier', 'a', 'photo one.jpg'), 'utf8'), 'first version');
    });

    await t.test('the Redis copy comes back as a file', async () => {
      await node([join(app, 'restore.mjs'), 'redis', 'rooms', join(dir, 'rooms.rdb')]);
      assert.match(await run('redis-check-rdb', [join(dir, 'rooms.rdb')]), /RDB looks OK/);
    });

    await t.test('a failure is reported as one, without any password in it', async () => {
      checkIns.length = 0;
      await assert.rejects(node([join(app, 'main.mjs'), 'once'], { BACKUP_POSTGRES_OTHER: 'postgresql://someone:other-password-123@127.0.0.1:1/none' }));
      const report = reports.at(-1);
      assert.equal(report.ok, false);
      assert.equal(report.items.find((item) => item.name === 'other').ok, false);
      // The rest still ran
      assert.equal(report.items.find((item) => item.name === 'app' && item.kind === 'postgres').ok, true);
      assert.deepEqual(checkIns, ['in_progress', 'error']);
      assert.doesNotMatch(JSON.stringify(reports), /password-123|report-token/);
    });
  });
});

test('one nightly run, then the hourly list, never twice in an hour', () => {
  const at = (iso) => new Date(iso);
  assert.equal(dueNow({}, 23, at('2026-12-23T10:00:00Z')), 'full');
  const ran = { fullAt: '2026-12-23T10:00:00Z', hourAt: '2026-12-23T10:00:00Z' };
  assert.equal(dueNow(ran, 23, at('2026-12-23T10:59:00Z')), null);
  assert.equal(dueNow(ran, 23, at('2026-12-23T11:00:00Z')), 'deletions');
  assert.equal(dueNow(ran, 23, at('2026-12-23T23:00:00Z')), 'full');
  assert.equal(dueNow({ fullAt: '2026-12-23T23:00:00Z' }, 23, at('2026-12-24T22:00:00Z')), 'deletions');
});
