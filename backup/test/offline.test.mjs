// Local fixtures only. The storage programs in these tests only log their arguments and return fixed answers.
import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_SETTINGS, readConfig } from '../config.mjs';
import { run } from '../exec.mjs';
import { judge } from '../guard.mjs';
import { clearLeftovers, withTempDir } from '../lifecycle.mjs';
import { report, settings } from '../report.mjs';
import * as store from '../store.mjs';

const config = { orbitUrl: 'https://orbit.example', reportToken: 'example' };

function setEnv(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const saved = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    });
  }
}

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'offline-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('Orbit requires an HTTPS origin before the first request', () => {
  const env = {
    BACKUP_NAME: 'alpha', BACKUP_DIR_X: '/fixture', RESTIC_REPOSITORY: 'local', RESTIC_PASSWORD: 'example',
    BACKUP_FILES_DEST: '/fixture', BACKUP_REPORT_TOKEN: 'example', SENTRY_CRONS_URL: 'https://monitor.example',
  };
  for (const ORBIT_URL of ['http://orbit.example', 'file:///orbit', 'orbit.example']) {
    assert.throws(() => readConfig({ ...env, ORBIT_URL }), /HTTPS/);
  }
  assert.equal(readConfig({ ...env, ORBIT_URL: 'https://orbit.example/' }).orbitUrl, config.orbitUrl);
});

test('a character split between writes reaches the caller whole', async () => {
  const program = `const s = Buffer.from('أ'); process.stdout.write(s.subarray(0, 1)); setTimeout(() => process.stdout.end(s.subarray(1)), 60)`;
  assert.equal(await run(process.execPath, ['-e', program]), 'أ');
});

test('a helper inheriting output cannot keep a run alive beyond its deadline', async (t) => {
  const file = join(await workspace(t), 'late');
  const helper = `setTimeout(() => require('node:fs').writeFileSync(process.argv[1], 'late'), 1800)`;
  const program = `require('node:child_process').spawn(process.execPath, ['-e', process.argv[1], process.argv[2]], { stdio: ['ignore', 1, 2] }).unref()`;
  const start = Date.now();
  await assert.rejects(run(process.execPath, ['-e', program, helper, file], { timeoutMs: 700 }), /timed out/);
  assert.ok(Date.now() - start < 1600);
  await new Promise((done) => setTimeout(done, 1800));
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});

test('cleanup respects the full workspace name even with a shared prefix', async (t) => {
  const dir = await workspace(t);
  setEnv(t, { TMPDIR: dir, BACKUP_NAME: 'alpha-old' });
  assert.equal(tmpdir(), dir);
  await withTempDir(async (other) => {
    process.env.BACKUP_NAME = 'alpha';
    const stale = join(dir, 'ubk-alpha.work-stale');
    await mkdir(stale);
    clearLeftovers();
    assert.deepEqual(await readdir(other), []);
    await assert.rejects(readdir(stale), { code: 'ENOENT' });
  });
});

test('acceptance follows the hold time, including delayed and older untagged copies', () => {
  const good = { state: 'good', count: 100, time: '2027-01-01T00:00:00Z' };
  const held = { state: 'held', count: 20, time: '2027-01-01T01:00:00Z' };
  const policy = { ...DEFAULT_SETTINGS, dropsAcceptedAt: '2027-01-01T02:00:00Z' };
  assert.match(judge([good, held], 20, policy), /held/);
  assert.match(judge([good, { ...held, heldAt: '2027-01-01T03:00:00Z' }], 20, policy), /held/);
  assert.equal(judge([good, { ...held, heldAt: policy.dropsAcceptedAt }], 20, policy), null);
  assert.equal(judge([good, { ...held, time: good.time, heldAt: policy.dropsAcceptedAt }], 20, policy), null);
});

test('report fields are redacted without changing numbers, keys or JSON structure', async (t) => {
  setEnv(t, { TEST_TOKEN: '123456', TEST_SECRET: 'detail', TEST_PASSWORD: 'line\ntext' });
  let sent;
  const logs = t.mock.method(console, 'log', () => {});
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    sent = options;
    return { ok: true };
  });
  await report(config, { items: [{ rows: 123456, detail: '123456 line\ntext' }] });
  assert.deepEqual(JSON.parse(sent.body), { items: [{ rows: 123456, detail: '*** ***' }] });
  assert.equal(sent.redirect, 'error');
  assert.equal(logs.mock.calls[0].arguments[0], '[backup] ' + sent.body);
});

test('settings replace the old file as a unit and a failed replacement leaves no temporary cache', async (t) => {
  const dir = await workspace(t);
  const path = join(dir, 'settings');
  await writeFile(path, '{}');
  await link(path, join(dir, 'previous'));
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => DEFAULT_SETTINGS }));
  assert.deepEqual(await settings(config, path), DEFAULT_SETTINGS);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), DEFAULT_SETTINGS);
  assert.equal(await readFile(join(dir, 'previous'), 'utf8'), '{}');
  const blocked = join(dir, 'blocked');
  await mkdir(blocked);
  assert.deepEqual(await settings(config, blocked), DEFAULT_SETTINGS);
  assert.deepEqual((await readdir(dir)).sort(), ['blocked', 'previous', 'settings']);
});

async function storage(t) {
  const dir = await workspace(t);
  const log = join(dir, 'log');
  const program = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'lsjson') console.log(JSON.stringify([
  { Name: 'old', ModTime: '2027-01-01' }, { Name: 'last', ModTime: '2027-01-05' },
]));
if (args[0] === 'lsf') console.log('f\\n'.repeat(Number(process.env.FIXTURE_LIST)));
if (args[0] === 'size') console.log(JSON.stringify({ count: Number(process.env.FIXTURE_SIZE), bytes: 8 }));
if (args.includes('snapshots')) console.log(JSON.stringify([{ time: '2027-01-01', tags: ['held', 'count-5', 'held-at-2027-01-03'] }]));
if (args[0] === 'cryptcheck' && process.env.FIXTURE_FAIL === 'yes') process.exitCode = 1;
`;
  for (const name of ['restic', 'rclone']) await writeFile(join(dir, name), program, { mode: 0o700 });
  setEnv(t, { PATH: dir, FIXTURE_LOG: log, TMPDIR: dir });
  return async () => (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
}

test('the hold tag leaves the capture timestamp intact', async (t) => {
  const calls = await storage(t);
  const [copy] = await store.snapshots('alpha', 'db', 'example');
  assert.equal(copy.time, '2027-01-01');
  assert.equal(copy.heldAt, '2027-01-03');
  const heldAt = await store.markHeld('id');
  assert.deepEqual((await calls()).at(-1).slice(-4), ['tag', '--add', 'held-at-' + heldAt, 'id']);
});

test('the minimum period also covers whole copies', async (t) => {
  const calls = await storage(t);
  const limits = { ...DEFAULT_SETTINGS, wholeDays: 1, minimumDays: 7 };
  await store.prune('alpha', limits, [], { whole: {} }, new Date('2027-01-06'));
  assert.equal((await calls()).some(([command]) => command === 'deletefile'), false);
  await store.prune('alpha', limits, [], { whole: {} }, new Date('2027-01-10'));
  assert.equal((await calls()).filter(([command]) => command === 'deletefile').length, 1);
});

for (const [listed, copied, fail] of [[2, 2, false], [20, 2, false], [20, 20, false], [20, 20, true]]) {
  test(`mirror with ${listed} listed and ${copied} staged, checks ${fail ? 'fail' : 'pass'}`, async (t) => {
    const calls = await storage(t);
    setEnv(t, { FIXTURE_LIST: String(listed), FIXTURE_SIZE: String(copied), FIXTURE_FAIL: fail ? 'yes' : 'no' });
    const assess = (count) => judge([{ state: 'good', count: 20 }], count, DEFAULT_SETTINGS);
    const mirror = store.mirrorBucket('alpha', 'media', 'local', {}, { assess });
    if (fail) await assert.rejects(mirror);
    else assert.equal(Boolean((await mirror).why), copied === 2);
    const commands = await calls();
    const writes = commands.filter((args) => args[2] === 'sealed:alpha/media/current');
    if (fail) assert.equal(writes.length, 0);
    else {
      assert.equal(writes.length, 1);
      assert.match(writes[0][1], /\/staging\//);
      assert.equal(writes[0][0], copied === 2 ? 'copy' : 'sync');
      assert.match(writes[0][4], copied === 2 ? /\/before-held\// : /\/replaced\//);
    }
    assert.equal(commands.at(-1)[0], 'purge');
    assert.match(commands.at(-1)[1], /\/staging\//);
  });
}
