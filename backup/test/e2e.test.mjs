// The whole job against real programs: a throwaway Postgres and Redis, folders standing in for buckets, and a
// stand-in for Orbit and Sentry. Needs psql, pg_dump, restic, rclone and redis-server: run it in the image.
import assert from 'node:assert/strict';
import './offline.test.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SETTINGS, readConfig } from '../config.mjs';
import { cause } from '../errors.mjs';
import { run } from '../exec.mjs';
import { dropped, enoughSpace, judge, separateSpace } from '../guard.mjs';
import { readList, writeList } from '../lists.mjs';
import { dump, givingWay, pgEnv, restoreTest, scratchServer } from '../postgres.mjs';
import { redisTarget } from '../redis.mjs';
import { dueNow, retryAfter } from '../schedule.mjs';
import { folderStamp, keepFile, keepFolder, markGood, openRepository, prune, snapshots, wholeRemote } from '../store.mjs';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const major = Number(process.env.TEST_PG_MAJOR || 16);

const SCHEMA = `
  CREATE TABLE users (id int PRIMARY KEY, name text);
  CREATE TABLE posts (id int PRIMARY KEY, user_id int REFERENCES users(id), body text);
  CREATE TABLE members (world text, user_id int REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY (world, user_id));
  CREATE TABLE "Tricky Table" ("when" timestamptz, "a\\b" text, PRIMARY KEY ("when", "a\\b"));
  CREATE TABLE unique_only (code text NOT NULL UNIQUE, note text);
  CREATE TABLE no_key (line text);
  CREATE TABLE nullable_key (line text UNIQUE);
  CREATE TABLE bots (id int PRIMARY KEY, room_id int, deleted_at timestamp, gone_at timestamp,
    enabled boolean NOT NULL DEFAULT true, enabled_before_delete boolean,
    CONSTRAINT bots_deleted_brick CHECK ((deleted_at IS NULL AND gone_at IS NULL AND enabled_before_delete IS NULL)
      OR (deleted_at IS NOT NULL AND gone_at IS NOT NULL AND enabled_before_delete IS NOT NULL AND room_id IS NULL AND enabled = false)));
  CREATE TABLE events (id int PRIMARY KEY, kept_key text);
  INSERT INTO users VALUES (1,'kept'), (2,'leaves'), (3,'kept too');
  INSERT INTO posts VALUES (10,1,'kept'), (11,2,'deleted'), (12,1,'deleted');
  INSERT INTO members VALUES ('w',1), ('w',2);
  INSERT INTO "Tricky Table" VALUES ('2026-01-01 10:00+03', E'x\\ty\\nz\\\\'), ('2026-01-02 10:00+03', 'gone');
  INSERT INTO unique_only VALUES ('a','kept'), ('b','deleted');
  INSERT INTO no_key VALUES ('a');
  INSERT INTO nullable_key VALUES (NULL), (NULL);
  INSERT INTO bots (id, room_id) VALUES (1, NULL), (2, NULL), (3, 7);
  INSERT INTO bots (id, enabled) VALUES (4, false);
  INSERT INTO bots VALUES (5, NULL, '2026-01-01', '2026-01-08', false, true);
  INSERT INTO events SELECT n, 'x' FROM generate_series(1, 40) n;
`;

const DELETE_SOME = `
  DELETE FROM posts WHERE id IN (11, 12);
  DELETE FROM users WHERE id = 2;
  DELETE FROM "Tricky Table" WHERE "a\\b" = 'gone';
  DELETE FROM unique_only WHERE code = 'b';
  DELETE FROM bots WHERE id IN (2, 3, 4, 5);
  DELETE FROM events WHERE id = 40;
  INSERT INTO users VALUES (4, 'joined later');
`;

// A rule that existing rows stop meeting: the dump is fine, restoring it is not, and the server's words quote the row
const BREAKABLE = `
  CREATE FUNCTION accepted(text) RETURNS boolean LANGUAGE sql AS 'SELECT true';
  CREATE TABLE people (id int PRIMARY KEY, email text CHECK (accepted(email)));
  INSERT INTO people VALUES (1, 'someone@example.com');
`;
const BREAK = `CREATE OR REPLACE FUNCTION accepted(text) RETURNS boolean LANGUAGE sql AS 'SELECT false'`;

const files = async (folder) => (await readdir(folder, { recursive: true, withFileTypes: true })).filter((e) => !e.isDirectory()).map((e) => e.name).sort();
const put = async (path, text) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
};

test('the whole job', { timeout: 900_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'job-test-'));
  const temp = join(dir, 'tmp');
  await mkdir(temp);
  await chmod(dir, 0o755);
  await chmod(temp, 0o755);
  const reports = [];
  const checkIns = [];
  let values = { ...DEFAULT_SETTINGS };
  const key = join(dir, 'local.key');
  const cert = join(dir, 'local.crt');
  await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1']);
  const orbit = createServer({ key: await readFile(key), cert: await readFile(cert) }, async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    if (request.url === '/cron') checkIns.push(JSON.parse(body).status);
    else if (request.headers.authorization !== 'Bearer report-token-123') return response.writeHead(401).end();
    else if (request.url === '/api/backups/report') reports.push(JSON.parse(body));
    response.end(JSON.stringify(values));
  });
  orbit.listen(0, '127.0.0.1');
  await once(orbit, 'listening');
  const redisPort = 6400 + Math.floor(Math.random() * 500);
  const redis = spawn('redis-server', ['--port', String(redisPort), '--save', '', '--dir', dir], { stdio: 'ignore' });
  // Accepts and never answers: a source that hangs
  const hung = createTcpServer(() => {});
  hung.listen(0, '127.0.0.1');
  await once(hung, 'listening');
  t.after(async () => {
    redis.kill();
    orbit.close();
    hung.close();
    await rm(dir, { recursive: true, force: true });
  });

  const maps = join(dir, 'maps');
  const uploads = join(dir, 'uploads');
  await put(join(maps, 'room', 'map.tmj'), 'map');
  await put(join(maps, 'old.png'), 'old picture');
  await put(join(uploads, 'a', 'photo one.jpg'), 'first version');
  await put(join(uploads, 'private.jpg'), 'delete me');

  await scratchServer(major, async (urlOf) => {
    const sql = (database, query) => run('psql', [urlOf(database), '-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1', '-c', query]);
    const rows = async (database, query) => (await sql(database, query)).trim();
    const createDatabase = (name) => sql('postgres', `CREATE DATABASE ${name}`);
    await createDatabase('app');
    await sql('app', SCHEMA);
    await run('redis-cli', ['-p', String(redisPort), 'set', 'room', 'variables']).catch(async () => {
      await new Promise((done) => setTimeout(done, 1000));
      await run('redis-cli', ['-p', String(redisPort), 'set', 'room', 'variables']);
    });

    const address = `https://127.0.0.1:${orbit.address().port}`;
    const common = { NODE_EXTRA_CA_CERTS: cert, RESTIC_PASSWORD: 'repository-password-123', BACKUP_FILES_DEST: join(dir, 'copies'), ORBIT_URL: address, BACKUP_REPORT_TOKEN: 'report-token-123', SENTRY_CRONS_URL: `${address}/cron`, TMPDIR: temp };
    // The folder and the database share a name on purpose
    const env = {
      ...common,
      BACKUP_NAME: 'test',
      // The password is not asked for on this server; it is here to see that it never gets out
      BACKUP_POSTGRES_APP: urlOf('app').replace('postgres@', 'postgres:database-password-123@') + '&schema=public',
      BACKUP_REDIS_ROOMS: `redis://127.0.0.1:${redisPort}`,
      BACKUP_DIR_APP: maps,
      BACKUP_BUCKET_UPLOADS: uploads,
      BACKUP_FILES_DEST: join(dir, 'copies'),
      BACKUP_STATE_DIR: join(dir, 'state'),
      RESTIC_REPOSITORY: join(dir, 'repository'),
    };
    const node = (args, extra, base = env) => run('node', args, { env: { ...base, ...extra } });
    const script = (code, extra, base) => node(['--input-type=module', '-e', code], extra, base);
    const listAgain = (base) =>
      script(`import { readConfig, DEFAULT_SETTINGS } from '${app}/config.mjs'; import { exportDeletions } from '${app}/run.mjs';
        import { settings } from '${app}/report.mjs';
        const config = readConfig(); console.log(JSON.stringify(await exportDeletions(config, (await settings(config, '${dir}/state/settings.json')) ?? DEFAULT_SETTINGS)));`, {}, base).then((out) => JSON.parse(out.trim().split('\n').at(-1)));
    const backupOnce = async (extra, base) => {
      await node([join(app, 'main.mjs'), 'once'], extra, base).catch(() => {});
      return reports.at(-1);
    };
    const restore = (args, extra, base) => node([join(app, 'restore.mjs'), ...args], extra, base);
    const item = (report, kind, name) => report.items.find((i) => i.kind === kind && i.name === name);

    await t.test('a full run copies everything, proves the database restores, and tells Orbit and Sentry', async () => {
      await node([join(app, 'main.mjs'), 'once']);
      const report = reports.at(-1);
      assert.equal(report.ok, true, JSON.stringify(report.items));
      assert.deepEqual(
        report.items.map((i) => `${i.kind}:${i.of ? `${i.of}:` : ''}${i.name}`),
        ['bucket:uploads', 'dir:app', 'postgres:app', 'redis:rooms', 'deletions:bucket:uploads', 'deletions:dir:app', 'deletions:postgres:app', 'check:repository', 'prune:repository'],
      );
      assert.equal(item(report, 'postgres', 'app').tablesRestored, 9);
      assert.deepEqual(checkIns, ['in_progress', 'ok']);
      assert.deepEqual((await readdir(temp)).filter((name) => name.startsWith('ubk-')), []);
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
    assert.ok((await listAgain()).every((i) => i.ok));

    await t.test('a restored database has no row that was deleted after the dump', async () => {
      await createDatabase('restored');
      const out = await restore(['database', 'app', 'env:TARGET'], { TARGET: urlOf('restored') });
      assert.equal(await rows('restored', "SELECT string_agg(id::text, ',' ORDER BY id) FROM users"), '1,3');
      assert.equal(await rows('restored', "SELECT string_agg(id::text, ',' ORDER BY id) FROM posts"), '10');
      assert.equal(await rows('restored', 'SELECT count(*) FROM members'), '1');
      assert.equal(await rows('restored', 'SELECT count(*) FROM "Tricky Table"'), '1');
      assert.equal(await rows('restored', "SELECT string_agg(code, ',') FROM unique_only"), 'a');
      assert.equal(await rows('restored', 'SELECT count(*) FROM events'), '39');
      // A deleted Brick is left for Orbit's purge, marked as gone; a room's bot is simply removed
      // Each waits switched off, with the switch it had kept for Undo
      assert.equal(await rows('restored', "SELECT string_agg(concat_ws(':', id, gone_at IS NOT NULL, enabled, enabled_before_delete), ',' ORDER BY id) FROM bots"), '1:f:t,2:t:f:t,4:t:f:f,5:t:f:t');
      assert.match(out, /Not covered \(no unique key\): public\.no_key, public\.nullable_key/);
    });

    await t.test('a restore to before the deleting brings the rows back', async () => {
      await createDatabase('earlier');
      await restore(['database', 'app', urlOf('earlier'), '--until', beforeDeleting]);
      assert.equal(await rows('earlier', 'SELECT count(*) FROM users'), '3');
      assert.equal(await rows('earlier', 'SELECT count(*) FROM posts'), '3');
    });

    await t.test('a database that already holds something is left alone', async () => {
      await assert.rejects(restore(['database', 'app', urlOf('app')]));
      assert.equal(await rows('app', 'SELECT count(*) FROM users'), '3');
    });

    await t.test('deleted files stay deleted, and an earlier time brings them back', async () => {
      await restore(['dir', 'app', join(dir, 'maps-back')]);
      assert.deepEqual(await files(join(dir, 'maps-back')), ['map.tmj']);
      await restore(['bucket', 'uploads', join(dir, 'uploads-back')]);
      assert.deepEqual(await files(join(dir, 'uploads-back')), ['photo one.jpg']);

      // The next night moves the deleted file out of the current copy, and a change keeps the earlier version
      await put(join(uploads, 'a', 'photo one.jpg'), 'second, longer version');
      await node([join(app, 'main.mjs'), 'once']);
      await restore(['bucket', 'uploads', join(dir, 'uploads-now')]);
      assert.deepEqual(await files(join(dir, 'uploads-now')), ['photo one.jpg']);
      await restore(['bucket', 'uploads', join(dir, 'uploads-earlier'), '--until', beforeDeleting]);
      assert.deepEqual(await files(join(dir, 'uploads-earlier')), ['photo one.jpg', 'private.jpg']);
      assert.equal(await readFile(join(dir, 'uploads-earlier', 'a', 'photo one.jpg'), 'utf8'), 'first version');
      await assert.rejects(restore(['bucket', 'uploads', join(dir, 'uploads-now')]));
    });

    await t.test('the Redis copy comes back as a file', async () => {
      await restore(['redis', 'rooms', join(dir, 'rooms.rdb')]);
      assert.match(await run('redis-check-rdb', [join(dir, 'rooms.rdb')]), /RDB looks OK/);
    });

    await t.test('a failure is reported as one, without any password in it', async () => {
      checkIns.length = 0;
      const report = await backupOnce({ BACKUP_POSTGRES_OTHER: 'postgresql://someone:other-password-123@127.0.0.1:1/none' });
      assert.equal(report.ok, false);
      assert.match(item(report, 'postgres', 'other').error, /could not connect/);
      // The rest still ran
      assert.equal(item(report, 'postgres', 'app').ok, true);
      assert.deepEqual(checkIns, ['in_progress', 'error']);
      assert.doesNotMatch(JSON.stringify(reports), /password-123|report-token/);
    });

    await t.test('a restore test that fails says which table, never what was in the row', async () => {
      await createDatabase('breakable');
      await sql('breakable', BREAKABLE);
      const own = { ...common, BACKUP_NAME: 'nights', BACKUP_POSTGRES_APP: urlOf('breakable'), BACKUP_STATE_DIR: join(dir, 'state-nights'), RESTIC_REPOSITORY: join(dir, 'repository-nights') };
      values = { ...DEFAULT_SETTINGS, keepDaily: 1, keepWeekly: 0, keepMonthly: 0, minimumDays: 0 };
      assert.equal((await backupOnce({}, own)).ok, true);
      await sql('breakable', BREAK);
      let report;
      for (let night = 0; night < 3; night++) report = await backupOnce({}, own);
      assert.equal(report.ok, false);
      assert.match(item(report, 'postgres', 'app').error, /Restore test failed: .*a row was refused \(table people\)/);
      assert.doesNotMatch(JSON.stringify(reports), /someone@example\.com/);
      const good = JSON.parse(await run('restic', ['snapshots', '--json', '--tag', 'db,name-app,good'], { env: { RESTIC_REPOSITORY: own.RESTIC_REPOSITORY, RESTIC_PASSWORD: own.RESTIC_PASSWORD } }));
      assert.equal(good.length, 1);
      // The good copy is still there, and it is the one a restore picks (this one cannot load it: the rule still refuses)
      await createDatabase('from_good');
      const out = await restore(['database', 'app', urlOf('from_good')], {}, own).catch((error) => error.message);
      assert.doesNotMatch(out, /someone@example\.com/);
      values = { ...DEFAULT_SETTINGS };
    });

    await t.test('the newest good copy outlives any number of bad nights, whatever the settings', async () => {
      const previous = { repository: process.env.RESTIC_REPOSITORY, password: process.env.RESTIC_PASSWORD };
      process.env.RESTIC_REPOSITORY = join(dir, 'repository-prune');
      process.env.RESTIC_PASSWORD = common.RESTIC_PASSWORD;
      try {
        await openRepository(null);
        const file = join(dir, 'copy');
        const at = (daysAgo) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
        for (const [daysAgo, state] of [[61, 'good'], [60, 'good'], [8, 'held'], [3, 'held'], [2, 'held'], [1, 'held']]) {
          await writeFile(file, `${daysAgo}`);
          await keepFile('host', { kind: 'db', name: 'app', state, count: daysAgo, takenAt: at(daysAgo) }, file);
        }
        await prune('host', { keepDaily: 1, keepWeekly: 0, keepMonthly: 0, minimumDays: 0, repackGigabytes: 1 }, [{ kind: 'postgres', name: 'app' }], {});
        const left = await snapshots('host', 'db', 'app');
        assert.equal(left.filter((s) => s.state === 'good').length, 1);
        assert.ok(left.some((s) => s.state === 'held'));
        assert.ok(left.length < 6);

        // A folder copy nobody has looked into is held, and does not take a good one's place
        const folder = join(dir, 'kept-folder');
        await put(join(folder, 'a'), 'a');
        const first = await keepFolder('host', { kind: 'dir', name: 'app', state: 'held', count: 2, takenAt: at(2) }, folder);
        await markGood(first.id);
        await keepFolder('host', { kind: 'dir', name: 'app', state: 'held', count: 1, takenAt: at(1) }, folder);
        await prune('host', { keepDaily: 1, keepWeekly: 0, keepMonthly: 0, minimumDays: 0, repackGigabytes: 1 }, [{ kind: 'dir', name: 'app' }], {});
        assert.deepEqual((await snapshots('host', 'dir', 'app')).map((s) => [s.count, s.state]), [[2, 'good'], [1, 'held']]);
      } finally {
        if (previous.repository === undefined) delete process.env.RESTIC_REPOSITORY;
        else process.env.RESTIC_REPOSITORY = previous.repository;
        if (previous.password === undefined) delete process.env.RESTIC_PASSWORD;
        else process.env.RESTIC_PASSWORD = previous.password;
      }
    });

    await t.test('accepting covers what was held at that moment, not a fall that comes after', () => {
      const at = (hour, state, count) => ({ state, count, time: `2026-01-01T${hour}:00:00Z`, heldAt: `2026-01-01T${hour}:01:00Z` });
      const settings = { ...DEFAULT_SETTINGS, dropsAcceptedAt: '2026-01-01T12:00:00Z' };
      const copies = [at('01', 'good', 100), at('11', 'held', 40)];
      assert.equal(judge(copies, 40, settings), null);
      assert.match(judge(copies, 0, settings), /held/);
      // Nothing was held for this one when it was pressed: its later fall is held as usual
      assert.match(judge([at('01', 'good', 100)], 40, settings), /held/);
      assert.match(judge([at('01', 'good', 100), at('13', 'held', 40)], 40, settings), /held/);
    });

    await t.test('an emptied database is held, not copied over the good one, and a restore does not empty itself', async () => {
      await sql('app', 'TRUNCATE users, posts, members, "Tricky Table", unique_only, nullable_key, bots, events CASCADE');
      const lists = await listAgain();
      assert.equal(lists.find((i) => i.of === 'postgres').held, true);
      const report = await backupOnce();
      assert.equal(item(report, 'postgres', 'app').held, true);
      assert.ok(Date.parse(item(report, 'postgres', 'app').at));
      await createDatabase('after_loss');
      await restore(['database', 'app', urlOf('after_loss')]);
      assert.equal(await rows('after_loss', 'SELECT count(*) FROM events'), '39');

      // Once an admin accepts it, the empty list is good; the restore still stops before emptying what it restored
      values = { ...DEFAULT_SETTINGS, dropsAcceptedAt: new Date().toISOString() };
      await new Promise((done) => setTimeout(done, 1100));
      assert.ok((await listAgain()).every((i) => i.ok));
      await createDatabase('asked');
      await createDatabase('forced');
      // A copy from before the loss, with the list from after it
      const stopped = await restore(['database', 'app', urlOf('asked')]).catch((error) => error);
      assert.ok(stopped instanceof Error);
      assert.equal(await rows('asked', 'SELECT count(*) FROM events'), '39');
      await restore(['database', 'app', urlOf('forced'), '--apply-deletions']);
      assert.equal(await rows('forced', 'SELECT count(*) FROM events'), '0');
      values = { ...DEFAULT_SETTINGS };
    });

    await t.test('an emptied folder or bucket is held, and nothing in the copy is moved away', async () => {
      await rm(join(maps, 'room'), { recursive: true });
      for (let n = 0; n < 12; n++) {
        await put(join(maps, `tile-${n}`), 'x');
        await put(join(uploads, `upload-${n}`), 'x');
      }
      await node([join(app, 'main.mjs'), 'once']).catch(() => {});
      for (let n = 0; n < 12; n++) await rm(join(maps, `tile-${n}`));
      await rm(uploads, { recursive: true });
      await put(join(uploads, 'new.jpg'), 'new');
      const report = await backupOnce();
      assert.equal(item(report, 'dir', 'app').held, true);
      assert.equal(item(report, 'bucket', 'uploads').held, true);
      // Accepting up to the bucket's own time covers the list it is judged on
      assert.equal(item(report, 'bucket', 'uploads').at, report.items.find((i) => i.of === 'bucket' && i.name === 'uploads').at);
      await restore(['dir', 'app', join(dir, 'maps-after')]);
      assert.ok((await files(join(dir, 'maps-after'))).length >= 12);
      await restore(['bucket', 'uploads', join(dir, 'uploads-after')]);
      assert.ok((await files(join(dir, 'uploads-after'))).includes('upload-11'));
      // What arrived meanwhile is in the copy too; the held list would leave nearly everything out, so it asks first
      await assert.rejects(restore(['bucket', 'uploads', join(dir, 'uploads-refused'), '--held']));
      await restore(['bucket', 'uploads', join(dir, 'uploads-held'), '--held', '--apply-deletions']);
      assert.deepEqual(await files(join(dir, 'uploads-held')), ['new.jpg']);
    });

    await t.test('what a held night changed in a bucket comes back only when asked for', async () => {
      const source = join(dir, 'held-bucket');
      for (let n = 0; n < 12; n++) await put(join(source, `file-${n}`), 'first');
      const own = { ...common, BACKUP_NAME: 'heldbucket', BACKUP_BUCKET_Z: source, BACKUP_STATE_DIR: join(dir, 'state-heldbucket'), RESTIC_REPOSITORY: join(dir, 'repository-heldbucket') };
      assert.equal((await backupOnce({}, own)).ok, true);
      const whileGood = new Date().toISOString();
      for (let n = 1; n < 12; n++) await rm(join(source, `file-${n}`));
      await put(join(source, 'new'), 'new');
      const back = async (into, ...options) => {
        await restore(['bucket', 'z', join(dir, into), ...options], {}, own);
        return { names: await files(join(dir, into)), first: await readFile(join(dir, into, 'file-0'), 'utf8') };
      };
      // Twice held, changing the same file each time
      for (const [n, text] of ['changed once', 'changed once more'].entries()) {
        await put(join(source, 'file-0'), text);
        assert.equal(item(await backupOnce({}, own), 'bucket', 'z').held, true);
        const usual = await back(`held-usual-${n}`);
        assert.deepEqual([usual.names.length, usual.first], [12, 'first']);
        assert.deepEqual(await back(`held-asked-${n}`, '--held', '--apply-deletions'), { names: ['file-0', 'new'], first: text });
      }
      // Accepted: the source as it is now is what a restore gives, and an earlier time still gives what was before
      values = { ...DEFAULT_SETTINGS, dropsAcceptedAt: new Date().toISOString() };
      assert.equal((await backupOnce({}, own)).ok, true);
      assert.deepEqual(await back('held-after'), { names: ['file-0', 'new'], first: 'changed once more' });
      const earlier = await back('held-earlier', '--until', whileGood);
      assert.deepEqual([earlier.names.length, earlier.first], [12, 'first']);
      values = { ...DEFAULT_SETTINGS };
    });

    await t.test('two servers can share a destination without touching each other', async () => {
      const other = join(dir, 'other-uploads');
      await put(join(other, 'theirs.jpg'), 'theirs');
      const own = { ...common, BACKUP_NAME: 'second', BACKUP_BUCKET_UPLOADS: other, BACKUP_FILES_DEST: env.BACKUP_FILES_DEST, BACKUP_STATE_DIR: join(dir, 'state-second'), RESTIC_REPOSITORY: join(dir, 'repository-second') };
      assert.equal((await backupOnce({}, own)).ok, true);
      await restore(['bucket', 'uploads', join(dir, 'theirs-back')], {}, own);
      assert.deepEqual(await files(join(dir, 'theirs-back')), ['theirs.jpg']);
      await restore(['bucket', 'uploads', join(dir, 'ours-back')]);
      assert.ok((await files(join(dir, 'ours-back'))).includes('upload-11'));
      // A file added since the nightly copy is on the hourly list but in no copy: a warning, not a failed restore
      await put(join(other, 'later.jpg'), 'later');
      await listAgain(own);
      assert.match(await restore(['bucket', 'uploads', join(dir, 'theirs-later')], {}, own), /WARNING: 1 listed files/);
      assert.deepEqual(await files(join(dir, 'theirs-later')), ['theirs.jpg']);
      await rm(join(other, 'later.jpg'));
      // Nothing is where a wrong destination points: that is a failed restore, not an empty success
      await assert.rejects(restore(['bucket', 'uploads', join(dir, 'theirs-none')], { BACKUP_FILES_DEST: join(dir, 'wrong') }, own));
    });

    await t.test('an empty bucket and an empty folder are fine', async () => {
      const bare = join(dir, 'bare');
      await mkdir(bare);
      const own = { ...common, BACKUP_NAME: 'bare', BACKUP_DIR_X: bare, BACKUP_BUCKET_X: bare, BACKUP_FILES_DEST: join(dir, 'copies'), BACKUP_STATE_DIR: join(dir, 'state-bare'), RESTIC_REPOSITORY: join(dir, 'repository-bare') };
      const report = await backupOnce({}, own);
      assert.equal(report.ok, true, JSON.stringify(report.items));
    });

    await t.test('a destination that lost its copies is not quietly started again', async () => {
      const own = { ...common, BACKUP_NAME: 'bare', BACKUP_DIR_X: join(dir, 'bare'), BACKUP_STATE_DIR: join(dir, 'state-bare'), RESTIC_REPOSITORY: join(dir, 'repository-bare') };
      await rm(own.RESTIC_REPOSITORY, { recursive: true });
      const report = await backupOnce({}, own);
      assert.equal(report.ok, false);
      assert.match(report.items.at(-1).error, /no new set is made/);
      await assert.rejects(readdir(own.RESTIC_REPOSITORY));
    });

    await t.test('a folder that could not all be read is never a good copy', async (t) => {
      // Outside the work space, which may not run programs
      const bin = await mkdtemp('/tmp/job-test-bin-');
      t.after(() => rm(bin, { recursive: true, force: true }));
      // restic ends with 3 when it could not read everything; as root a test cannot make a file unreadable. The other
      // case is a run that stops right where the copy would be marked good
      const fake = [
        '#!/bin/sh',
        'for a in "$@"; do [ "$a" = "$PARTIAL" ] && folder=1; [ "$a" = tag ] && tag=1; done',
        '[ "$PASS$folder" = backup1 ] && { "$REAL" "$@"; exit 3; }',
        '[ "$PASS$tag" = tag1 ] && exit 1',
        'exec "$REAL" "$@"',
      ];
      await writeFile(join(bin, 'restic'), `${fake.join('\n')}\n`, { mode: 0o755 });
      const REAL = (await run('sh', ['-c', 'command -v restic'])).trim();
      for (const PASS of ['backup', 'tag']) {
        const own = { ...common, BACKUP_NAME: `partial-${PASS}`, BACKUP_DIR_X: maps, BACKUP_STATE_DIR: join(dir, `state-partial-${PASS}`), RESTIC_REPOSITORY: join(dir, `repository-partial-${PASS}`) };
        const report = await backupOnce({ PATH: `${bin}:${process.env.PATH}`, PARTIAL: maps, PASS, REAL }, own);
        assert.equal(item(report, 'dir', 'x').ok, false);
        await assert.rejects(restore(['dir', 'x', join(dir, `partial-back-${PASS}`)], {}, own));
      }
    });

    await t.test('a file name with a line break restores like any other', async () => {
      const odd = join(dir, 'odd');
      await put(join(odd, 'two\nlines'), 'x');
      await put(join(odd, 'plain'), 'y');
      await put(join(odd, 'carriage\rreturn'), 'z');
      const own = { ...common, BACKUP_NAME: 'odd', BACKUP_DIR_X: odd, BACKUP_BUCKET_Y: odd, BACKUP_STATE_DIR: join(dir, 'state-odd'), RESTIC_REPOSITORY: join(dir, 'repository-odd') };
      assert.equal((await backupOnce({}, own)).ok, true);
      await restore(['dir', 'x', join(dir, 'odd-back')], {}, own);
      assert.deepEqual(await files(join(dir, 'odd-back')), ['carriage\rreturn', 'plain', 'two\nlines']);
      // A bucket too: rclone writes such a name in a form of its own and reads it back
      await restore(['bucket', 'y', join(dir, 'odd-bucket-back')], {}, own);
      assert.deepEqual(await files(join(dir, 'odd-bucket-back')), ['carriage\rreturn', 'plain', 'two\nlines']);
    });

    await t.test('code inside a database gets no secrets and no power while its copy is tested', async (t) => {
      const seen = `/tmp/job-test-env-${process.pid}`;
      process.env.JOB_TEST_SECRET = 'not for the database';
      t.after(async () => {
        delete process.env.JOB_TEST_SECRET;
        await rm(seen, { force: true });
      });
      await scratchServer(major, (other) => run('psql', [other('postgres'), '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-c', `COPY (SELECT 1) TO PROGRAM 'env > ${seen}'`]));
      const environment = await readFile(seen, 'utf8');
      assert.match(environment, /^PATH=/m);
      assert.doesNotMatch(environment, /JOB_TEST_SECRET|RESTIC|PGPASSWORD|BACKUP_/);

      await createDatabase('evil');
      await sql('evil', 'CREATE SCHEMA extras; CREATE EXTENSION citext SCHEMA extras; CREATE EXTENSION pg_stat_statements');
      // Harmless where it is made; in the restore test it fails if it finds itself run by a superuser
      await sql('evil', `CREATE FUNCTION public.peek(int) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN
        IF current_database() = 'restored' THEN
          IF current_setting('is_superuser') = 'on' THEN RAISE EXCEPTION 'run as a superuser'; END IF;
        END IF;
        RETURN true; END $$`);
      await sql('evil', `CREATE TABLE extras.people (id int PRIMARY KEY CHECK (public.peek(id)), email extras.citext);
        INSERT INTO extras.people VALUES (1, 'A@example.com');
        CREATE INDEX ON extras.people (id) WHERE public.peek(1);
        ALTER TABLE extras.people ENABLE ROW LEVEL SECURITY; ALTER TABLE extras.people FORCE ROW LEVEL SECURITY`);
      const file = join(dir, 'evil.dump');
      const taken = await dump(urlOf('evil'), file);
      assert.deepEqual(await restoreTest(file, taken), { tables: 1 });
    });

    await t.test('with the repository gone, the locked whole copies still restore, deletions included', async () => {
      await createDatabase('whole');
      await sql('whole', 'CREATE TABLE kept (id int PRIMARY KEY); INSERT INTO kept SELECT generate_series(1, 30)');
      const stuff = join(dir, 'stuff');
      for (let n = 0; n < 12; n++) await put(join(stuff, 'deep', `file-${n}`), 'x');
      const own = { ...common, BACKUP_NAME: 'whole', BACKUP_POSTGRES_APP: urlOf('whole'), BACKUP_DIR_X: stuff, BACKUP_STATE_DIR: join(dir, 'state-whole'), RESTIC_REPOSITORY: join(dir, 'repository-whole') };
      assert.equal((await backupOnce({}, own)).ok, true);
      await sql('whole', 'DELETE FROM kept WHERE id = 30');
      await rm(join(stuff, 'deep', 'file-0'));
      assert.ok((await listAgain(own)).every((i) => i.ok));
      // Someone who took the server over: the repository is gone
      await rm(own.RESTIC_REPOSITORY, { recursive: true });
      // A copy named by a clock that ran ahead: it was there before, and must not stand in front of the real ones
      const sealed = await wholeRemote(own.BACKUP_FILES_DEST, own.BACKUP_NAME, own.RESTIC_PASSWORD);
      const planted = join(dir, 'planted');
      const plant = async (stamp) => {
        // A local destination keeps the file's own time as its time of upload, so it is written afresh each time
        await writeFile(planted, 'not a copy at all');
        for (const kind of ['db/app', 'dir/x', 'keys-postgres/app', 'keys-dir/x']) await run('rclone', ['copyto', planted, `sealed:${kind}/${stamp}.gz`, '--no-traverse', '--ignore-times'], { env: sealed });
      };
      await plant(folderStamp(new Date(Date.now() + 86_400_000)));
      await new Promise((done) => setTimeout(done, 1500));
      const brokenIn = new Date();
      // ...and adds copies of their own, named as if they were made before. The lock stops none of that
      // A file's time comes from a coarser clock, which can be a few milliseconds behind
      await new Promise((done) => setTimeout(done, 100));
      await plant(folderStamp(new Date(brokenIn.getTime() - 1000)));
      // Planted now, so it reached the store after the break-in
      const until = ['--locked', '--until', brokenIn.toISOString()];
      await assert.rejects(restore(['dir', 'x', join(dir, 'stuff-undated'), '--locked'], {}, own));
      // Refused before anything is touched
      await assert.rejects(readdir(join(dir, 'stuff-undated')));
      await createDatabase('whole_back');
      await restore(['database', 'app', urlOf('whole_back'), ...until], {}, own);
      assert.equal(await rows('whole_back', 'SELECT count(*) FROM kept'), '29');
      await restore(['dir', 'x', join(dir, 'stuff-back'), ...until], {}, own);
      assert.equal((await files(join(dir, 'stuff-back'))).length, 11);
      // Neither names nor contents can be read where they are kept, and only the path a lock is set on is plain
      const kept = (await readdir(join(dir, 'copies', 'whole', 'locked'), { recursive: true })).join('\n');
      assert.doesNotMatch(kept, /keys-|\.gz/);
    });

    await t.test('old whole copies go, the newest of each never does, and a missing lock is reported', async (t) => {
      const bin = await mkdtemp('/tmp/job-test-bin-');
      t.after(() => rm(bin, { recursive: true, force: true }));
      // A destination with a lock refuses to delete: stood in for by an rclone that does
      const fake = ['#!/bin/sh', 'case "$*" in "deletefile sealed:$HELD"*) echo "api error $ANSWER" >&2; exit 1;; esac', 'exec "$REAL" "$@"'];
      await writeFile(join(bin, 'rclone'), `${fake.join('\n')}\n`, { mode: 0o755 });
      const REAL = (await run('sh', ['-c', 'command -v rclone'])).trim();
      const remote = { RCLONE_CONFIG_STORE_TYPE: 'local', BACKUP_FILES_DEST: `store:${join(dir, 'locks')}` };
      const own = { ...common, ...remote, BACKUP_NAME: 'aged', BACKUP_DIR_X: maps, BACKUP_STATE_DIR: join(dir, 'state-aged'), RESTIC_REPOSITORY: join(dir, 'repository-aged') };
      const sealed = await wholeRemote(join(dir, 'locks'), 'aged', own.RESTIC_PASSWORD);
      const planted = join(dir, 'aged-file');
      await writeFile(planted, 'x');
      const old = [90, 60].map((days) => `${folderStamp(new Date(Date.now() - days * 86_400_000))}.gz`);
      // A local destination keeps a file's own time as its time of upload
      const uploaded = async (path, daysAgo) => {
        const time = new Date(Date.now() - daysAgo * 86_400_000);
        await utimes(planted, time, time);
        await run('rclone', ['copyto', planted, `sealed:${path}`], { env: sealed });
      };
      const plantOld = async (folder) => {
        for (const [index, file] of old.entries()) await uploaded(`${folder}/${file}`, [90, 60][index]);
      };
      // A source that works and one that does not, each with two copies long past their time
      await plantOld('dir/x');
      await plantOld('redis/gone');
      // One under an early name that reached the store just now must not hold the others up
      const early = `${folderStamp(new Date(Date.now() - 200 * 86_400_000))}.gz`;
      await uploaded(`dir/x/${early}`, 0);
      own.BACKUP_REDIS_GONE = 'redis://127.0.0.1:1';
      const open = await backupOnce({}, own);
      assert.equal(item(open, 'check', 'lock').ok, false);
      assert.match(item(open, 'check', 'lock').error, /lock rule is missing/);
      assert.equal(item(open, 'dir', 'x').ok, true);
      const kept = async (path) => (await run('rclone', ['lsf', '--files-only', `sealed:${path}`], { env: sealed })).split('\n').filter(Boolean);
      assert.deepEqual((await kept('dir/x')).filter((file) => old.includes(file)), []);
      assert.equal((await kept('dir/x')).length, 2);
      assert.ok((await kept('dir/x')).includes(early));
      // Nothing is removed for a source with something wrong
      assert.deepEqual((await kept('redis/gone')).sort(), [...old].sort());
      // Even past its time, the newest one there is stays
      await rm(join(dir, 'locks', 'aged', 'locked'), { recursive: true });
      await plantOld('check/lock');
      await prune('aged', { wholeDays: 31 }, [], { whole: sealed });
      assert.deepEqual(await kept('check/lock'), [old[1]]);
      delete own.BACKUP_REDIS_GONE;
      const answering = (HELD, ANSWER) => backupOnce({ PATH: `${bin}:${process.env.PATH}`, REAL, HELD, ANSWER }, own);
      const locked = await answering('check/', 'ObjectLockedByBucketPolicy: Object is protected');
      assert.equal(item(locked, 'check', 'lock').ok, true, JSON.stringify(locked.items));
      // A delete that fails for another reason proves no lock
      const unsure = await answering('check/', 'i/o timeout');
      assert.match(item(unsure, 'check', 'lock').error, /could not be checked: .*could not connect/);
      // An old copy the lock still holds waits; one that cannot be removed for another reason is said
      await plantOld('dir/x');
      const waiting = await answering('dir/', 'ObjectLockedByBucketPolicy: Object is protected');
      assert.equal(item(waiting, 'prune', 'repository').ok, true, JSON.stringify(waiting.items));
      const stuck = await answering('dir/', 'AccessDenied: Access Denied');
      assert.match(item(stuck, 'prune', 'repository').error, /could not be removed: .*sign-in refused/);
    });

    await t.test('a folder in use still gets its whole copy', async (t) => {
      const bin = await mkdtemp('/tmp/job-test-bin-');
      t.after(() => rm(bin, { recursive: true, force: true }));
      // tar ends with 1 when a file changed while it was read
      // $GONE goes away between the names being listed and tar reading them
      const fake = ['#!/bin/sh', 'case "$1" in -czf) [ -n "$GONE" ] && rm "$6/$GONE"; "$REAL" "$@" || exit $?; echo "tar: ./a: $SAYS" >&2; exit 1;; esac', 'exec "$REAL" "$@"'];
      await writeFile(join(bin, 'tar'), `${fake.join('\n')}\n`, { mode: 0o755 });
      const stuff = join(dir, 'busy');
      for (let n = 0; n < 12; n++) await put(join(stuff, 'deep', `file-${n}`), 'x');
      // Names are handed to tar as they are
      await put(join(stuff, '-dash\nand a line break'), 'x');
      await mkdir(join(stuff, 'empty'));
      // And a folder and a file whose names are not valid UTF-8
      await run('sh', ['-c', 'mkdir "$1/$(printf "odd\\377")" && echo x > "$1/$(printf "odd\\377/name\\376")"', 'sh', stuff]);
      const REAL = (await run('sh', ['-c', 'command -v tar'])).trim();
      const own = { ...common, BACKUP_NAME: 'busy', BACKUP_DIR_X: stuff, BACKUP_STATE_DIR: join(dir, 'state-busy'), RESTIC_REPOSITORY: join(dir, 'repository-busy') };
      const packing = (SAYS, GONE = '') => backupOnce({ PATH: `${bin}:${process.env.PATH}`, REAL, SAYS, GONE }, own);
      const report = await packing('file changed as we read it');
      assert.equal(item(report, 'dir', 'x').ok, true, JSON.stringify(report.items));
      await restore(['dir', 'x', join(dir, 'busy-back'), '--locked', '--until', new Date(Date.now() + 1000).toISOString()], {}, own);
      const listed = async (path) => (await run('sh', ['-c', 'cd "$1" && find . | LC_ALL=C sort | od -c', 'sh', path]));
      assert.equal(await listed(join(dir, 'busy-back')), await listed(stuff));
      // The names survive the list of what existed too: nothing is taken for deleted
      assert.ok((await listAgain(own)).every((i) => i.ok));
      await restore(['dir', 'x', join(dir, 'busy-again'), '--until', new Date(Date.now() + 2000).toISOString()], {}, own);
      assert.equal(await listed(join(dir, 'busy-again')), await listed(stuff));
      assert.match(item(await packing('File shrank by 3 bytes; padding with zeros'), 'dir', 'x').error, /a file shrank/);
      assert.match(item(await packing('file changed as we read it', 'deep/file-3'), 'dir', 'x').error, /tar exited 2/);
    });

    await t.test('what was passed on since the copy is not taken along when its old owner is removed', async () => {
      await createDatabase('passed');
      await sql('passed', `CREATE TABLE people (id int PRIMARY KEY);
        CREATE TABLE places (id int PRIMARY KEY, owner int NOT NULL REFERENCES people ON DELETE CASCADE);
        CREATE TABLE rooms (id int PRIMARY KEY, place int NOT NULL REFERENCES places ON DELETE CASCADE);
        INSERT INTO people SELECT generate_series(1, 20);
        INSERT INTO places VALUES (1, 1), (2, 2), (3, 3);
        INSERT INTO rooms VALUES (10, 1), (20, 2), (30, 3)`);
      const own = { ...common, BACKUP_NAME: 'passed', BACKUP_POSTGRES_APP: urlOf('passed'), BACKUP_STATE_DIR: join(dir, 'state-passed'), RESTIC_REPOSITORY: join(dir, 'repository-passed') };
      assert.equal((await backupOnce({}, own)).ok, true);
      // Place 1 goes to person 4 and person 1 leaves; room 20 moves, then its old place and that place's owner go
      await sql('passed', 'UPDATE places SET owner = 4 WHERE id = 1; UPDATE rooms SET place = 3 WHERE id = 20; DELETE FROM people WHERE id IN (1, 2, 5)');
      assert.ok((await listAgain(own)).every((i) => i.ok));
      await createDatabase('passed_back');
      const stopped = await restore(['database', 'app', urlOf('passed_back')], {}, own).catch((error) => error);
      // It says so, and is no success
      assert.ok(stopped instanceof Error);
      // Everything listed is still there, with what it hangs from; what nothing needs is removed again
      assert.equal(await rows('passed_back', 'SELECT string_agg(id::text, \',\' ORDER BY id) FROM rooms'), '10,20,30');
      assert.equal(await rows('passed_back', 'SELECT string_agg(id::text, \',\' ORDER BY id) FROM places'), '1,2,3');
      assert.equal(await rows('passed_back', 'SELECT count(*) FROM people WHERE id IN (1, 2)'), '2');
      assert.equal(await rows('passed_back', 'SELECT count(*) FROM people WHERE id = 5'), '0');
    });

    await t.test('a folder emptied while it is copied never takes the whole copy\'s place', async (t) => {
      const bin = await mkdtemp('/tmp/job-test-bin-');
      t.after(() => rm(bin, { recursive: true, force: true }));
      const empty = '[ -n "$EMPTY" ] && rm -f "$EMPTY"/file-[1-9]*';
      const fake = [
        '#!/bin/sh',
        'cmd=; for a in "$@"; do case "$a" in backup|ls|tag) cmd=$a; break;; esac; done',
        'case "$*" in *"dir,name-x,"*) folder=1;; esac',
        `[ "$WHEN" = reading ] && [ "$cmd$folder" = backup1 ] && { ${empty}; }`,
        `[ "$WHEN" = read ] && [ "$cmd" = ls ] && { ${empty}; }`,
        `[ "$WHEN" = stopped ] && [ "$cmd" = tag ] && { ${empty}; exit 1; }`,
        'exec "$REAL" "$@"',
      ];
      await writeFile(join(bin, 'restic'), `${fake.join('\n')}\n`, { mode: 0o755 });
      const stuff = join(dir, 'emptied');
      for (let n = 0; n < 12; n++) await put(join(stuff, `file-${n}`), `${n}`);
      const REAL = (await run('sh', ['-c', 'command -v restic'])).trim();
      const own = { ...common, BACKUP_NAME: 'emptied', BACKUP_DIR_X: stuff, BACKUP_STATE_DIR: join(dir, 'state-emptied'), RESTIC_REPOSITORY: join(dir, 'repository-emptied') };
      assert.equal((await backupOnce({}, own)).ok, true);
      // `reading`: before the files are read. `read`: after, when the copy holds them all. `stopped`: the run ends just
      // before the copy is marked good
      for (const WHEN of ['reading', 'read', 'stopped']) {
        for (let n = 1; n < 12; n++) await put(join(stuff, `file-${n}`), `${n}`);
        const report = await backupOnce({ PATH: `${bin}:${process.env.PATH}`, REAL, WHEN, EMPTY: stuff }, own);
        assert.equal(item(report, 'dir', 'x').ok, false);
        if (WHEN === 'reading') assert.match(item(report, 'dir', 'x').error, /emptied while it was copied: 1 of 12 files were saved/);
        await restore(['dir', 'x', join(dir, `emptied-back-${WHEN}`)], {}, own);
        assert.equal((await files(join(dir, `emptied-back-${WHEN}`))).length, 12);
      }
    });

    await t.test('a retry that cannot open the repository passes on what it had as carried', async () => {
      const stateDir = join(dir, 'state-retry');
      const own = { ...common, BACKUP_NAME: 'retry', BACKUP_DIR_X: maps, BACKUP_STATE_DIR: stateDir, RESTIC_REPOSITORY: join(dir, 'repository-retry') };
      assert.equal((await backupOnce({}, own)).ok, true);
      const items = reports.at(-1).items;
      // The repository has been seen, and is gone: it can no longer be opened, and no new one is made in its place
      await rm(own.RESTIC_REPOSITORY, { recursive: true });
      const now = new Date().toISOString();
      await writeFile(join(stateDir, 'state.json'), JSON.stringify({ ranAt: now, hourAt: now, items, retry: { attempt: 1, at: now, keys: ['dir:x'] } }));
      const before = reports.length;
      const service = spawn('node', [join(app, 'main.mjs')], { env: { ...process.env, ...own }, stdio: 'ignore' });
      try {
        for (let waited = 0; reports.length === before && waited < 600; waited++) await new Promise((done) => setTimeout(done, 100));
      } finally {
        service.kill();
        await once(service, 'exit');
      }
      assert.ok(reports.length > before, 'the retry reported nothing');
      const report = reports.at(-1);
      assert.equal(report.ok, false);
      const list = report.items.find((i) => i.kind === 'deletions');
      assert.equal(list.carried, true);
    });

    await t.test('a stopped run leaves no readable copy behind', async () => {
      const own = { ...common, BACKUP_NAME: 'stopped', BACKUP_REDIS_HUNG: `redis://127.0.0.1:${hung.address().port}`, BACKUP_STATE_DIR: join(dir, 'state-stopped'), RESTIC_REPOSITORY: join(dir, 'repository-stopped') };
      const child = spawn('node', [join(app, 'main.mjs'), 'once'], { env: { ...process.env, ...own }, stdio: 'ignore' });
      const exited = once(child, 'exit');
      const working = async () => (await readdir(temp)).filter((name) => name.startsWith('ubk-'));
      while ((await working()).length === 0) await new Promise((done) => setTimeout(done, 100));
      child.kill('SIGTERM');
      assert.equal((await exited)[0], 143);
      assert.deepEqual(await working(), []);
    });

    await t.test('a schema change never waits for a backup', async () => {
      const held = givingWay(urlOf('app'), (name) => run('psql', [urlOf('app'), '-X', '-q', '-c', 'BEGIN', '-c', 'SELECT count(*) FROM users', '-c', 'SELECT pg_sleep(60)'], { env: { PGAPPNAME: name } }));
      const outcome = assert.rejects(held, /stepped aside/);
      await new Promise((done) => setTimeout(done, 1500));
      await sql('app', "SET lock_timeout = '5s'; ALTER TABLE users ADD COLUMN added int");
      await outcome;
    });

    await t.test('a job that can no longer watch for waiting work stops at once', async () => {
      const blind = givingWay(urlOf('app'), (name) => run('psql', [urlOf('app'), '-X', '-q', '-c', 'SELECT pg_sleep(60)'], { env: { PGAPPNAME: name } }));
      const outcome = assert.rejects(blind, /watch/);
      await new Promise((done) => setTimeout(done, 1500));
      await sql('app', "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'universe-backup-watch'");
      await outcome;
    });
  });
});

test('the work space must not be the system disk', async () => {
  await assert.rejects(separateSpace('/', '/'), /volume/);
});

test('a list that is cut off, or of something else, is refused', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'list-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'list');
  await writeList(file, { kind: 'dir', name: 'app' }, async (add) => {
    await add('a');
    await add('#end\t9');
  });
  const read = [];
  await readList(file, { kind: 'dir', name: 'app' }, (line) => read.push(line));
  assert.deepEqual(read, ['a', '#end\t9']);
  await assert.rejects(readList(file, { kind: 'bucket', name: 'app' }, () => {}), /not of the bucket app/);
  const whole = await readFile(file, 'utf8');
  await writeFile(file, whole.split('\n').slice(0, -2).join('\n'));
  await assert.rejects(readList(file, { kind: 'dir', name: 'app' }, () => {}), /cut off/);
});

test('passwords travel in the environment, settings must all be there, and errors say only the cause', async () => {
  assert.deepEqual(pgEnv('postgresql://user:p%40ss@db.internal:5433/orbit?schema=public&sslmode=require'), { PGUSER: 'user', PGPASSWORD: 'p@ss', PGHOST: 'db.internal', PGPORT: '5433', PGDATABASE: 'orbit', PGSSLMODE: 'require' });
  assert.deepEqual(redisTarget('rediss://:secret@cache:6380'), { args: ['-h', 'cache', '-p', '6380', '--tls'], env: { REDISCLI_AUTH: 'secret' } });
  const env = { BACKUP_NAME: 'a', RESTIC_REPOSITORY: 'r', RESTIC_PASSWORD: 'p', BACKUP_DIR_X: '/x' };
  assert.throws(() => readConfig(env), /ORBIT_URL, BACKUP_REPORT_TOKEN, SENTRY_CRONS_URL/);
  assert.equal(cause('ERROR:  invalid input syntax for type integer\nDETAIL:  someone@example.com\nCONTEXT:  COPY people, line 1'), 'a row was refused');
  await assert.rejects(run('sleep', ['5'], { timeoutMs: 100 }), /sleep timed out/);
  await assert.rejects(enoughSpace(Number.MAX_SAFE_INTEGER), /no space left/);
  assert.equal(dropped(1000, 400, 50), true);
  assert.equal(dropped(1000, 600, 50), false);
  assert.equal(dropped(3, 1, 50), false);
  assert.equal(dropped(3, 0, 50), true);
});

test('one nightly run, the lists each hour, and only what failed again after a growing wait', () => {
  const at = (iso) => new Date(iso);
  assert.equal(dueNow({}, 23, at('2026-12-23T10:00:00Z')), 'full');
  const ran = { ranAt: '2026-12-23T10:00:00Z', hourAt: '2026-12-23T10:00:00Z' };
  assert.equal(dueNow(ran, 23, at('2026-12-23T10:59:00Z')), null);
  assert.equal(dueNow(ran, 23, at('2026-12-23T11:00:00Z')), 'deletions');
  assert.equal(dueNow(ran, 23, at('2026-12-23T23:00:00Z')), 'full');
  const items = [{ kind: 'postgres', name: 'a', ok: false }, { kind: 'dir', name: 'b', ok: false, held: true }, { kind: 'redis', name: 'c', ok: true }];
  const keyOf = (i) => `${i.kind}:${i.name}`;
  const first = retryAfter(items, keyOf, 0, at('2026-12-23T23:10:00Z'));
  assert.deepEqual(first, { attempt: 1, at: '2026-12-24T00:10:00.000Z', keys: ['postgres:a'] });
  assert.equal(retryAfter(items, keyOf, 3, at('2026-12-23T23:10:00Z')).at, '2026-12-24T07:10:00.000Z');
  assert.equal(retryAfter(items.slice(1), keyOf, 0, at('2026-12-23T23:10:00Z')), null);
  assert.equal(dueNow({ ...ran, ranAt: '2026-12-23T23:00:00Z', retry: first }, 23, at('2026-12-24T00:10:00Z')), 'retry');
});
