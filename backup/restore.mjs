// Getting things back. See README.md. Nothing here touches a live system unless its address is given.
//   node restore.mjs list
//   node restore.mjs database <name> <empty-database-url> [--until <iso-time>]
//   node restore.mjs bucket <name> <destination> [--until <iso-time>]
//   node restore.mjs dir <name> <empty-folder> [--until <iso-time>]
//   node restore.mjs redis <name> <file> [--until <iso-time>]
// Without --until you get the newest copy. With it, things as they were before that time.
// Whatever was deleted between the copy and the newest list of what existed (before --until) stays deleted.
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { parseArgs } from 'node:util';
import { run } from './exec.mjs';
import { pgBin, reapplyDeletions, serverMajor } from './postgres.mjs';
import { folderStamp, sealedRemote, snapshots, takeFile, withTempDir } from './store.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { until: { type: 'string' } } });
const [command, name, target] = positionals;
const host = process.env.BACKUP_NAME;
const until = values.until ? Date.parse(values.until) : Infinity;
if (Number.isNaN(until)) throw new Error('--until needs a time like 2026-12-23T14:00:00Z');

async function newest(kind, after = 0) {
  const all = await snapshots(host, kind, name);
  return all.filter((s) => Date.parse(s.time) <= until && Date.parse(s.time) > after).at(-1);
}

async function copyOf(kind) {
  const chosen = await newest(kind);
  if (!chosen) throw new Error(`No ${kind} copy of ${name} found`);
  console.log(`Using the copy of ${chosen.time} (${chosen.short_id})`);
  return chosen;
}

/**
 * The list of what existed, saved to `file`. Only a list taken after the copy says anything about deletions: an
 * older one would not know what was added in between, and would remove it. False when there is none.
 */
async function listAfter(copy, file) {
  const list = await newest('keys', copy ? Date.parse(copy.time) : 0);
  if (!list) return false;
  console.log(`Applying deletions up to ${list.time}`);
  await takeFile(list.id, 'keys', name, file);
  return true;
}

async function mustBeEmpty(folder) {
  await mkdir(folder, { recursive: true });
  if ((await readdir(folder)).length) throw new Error(`${folder} is not empty`);
}

async function database() {
  const count = `SELECT count(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema')`;
  if ((await run('psql', [target, '-X', '-A', '-t', '-c', count])).trim() !== '0') throw new Error('That database is not empty. Restore into a new, empty database.');
  const major = await serverMajor(target);
  await withTempDir(async (dir) => {
    const copy = await copyOf('db');
    const file = join(dir, 'dump');
    await takeFile(copy.id, 'db', name, file);
    await run(pgBin('pg_restore', major), ['--exit-on-error', '--no-owner', '--no-privileges', `--dbname=${target}`, file]);
    // A restore is not finished until what people deleted is deleted again
    const list = join(dir, 'keys');
    if (!(await listAfter(copy, list))) return console.log('Nothing is known to have been deleted since that copy.');
    const { removed, notCovered } = await reapplyDeletions(target, list);
    console.log(`Deleted since that copy, removed again: ${JSON.stringify(removed)}`);
    if (notCovered.length) console.log(`Not covered (no unique key): ${notCovered.join(', ')}`);
  });
}

async function folder() {
  await mustBeEmpty(target);
  const copy = await copyOf('dir');
  // Into the folder itself, not under the full path it was copied from
  await run('restic', ['restore', `${copy.id}:${copy.paths[0]}`, '--target', target]);
  await withTempDir(async (dir) => {
    const list = join(dir, 'names');
    if (!(await listAfter(copy, list))) return console.log('Nothing is known to have been deleted since that copy.');
    const kept = new Set((await readFile(list, 'utf8')).split('\n'));
    let removed = 0;
    for (const entry of await readdir(target, { recursive: true, withFileTypes: true })) {
      const path = join(entry.parentPath, entry.name);
      if (entry.isDirectory() || kept.has(relative(target, path))) continue;
      await rm(path);
      removed++;
    }
    console.log(`Deleted since that copy, removed again: ${removed} files`);
  });
}

async function bucket() {
  const env = await sealedRemote(process.env.BACKUP_FILES_DEST, process.env.RESTIC_PASSWORD);
  // Versions replaced after --until are how things were then; they go first, then the current copy fills the rest
  const from = [];
  if (values.until) {
    const after = folderStamp(new Date(until));
    const folders = await run('rclone', ['lsf', '--dirs-only', `sealed:${name}/replaced`], { env }).catch(() => '');
    from.push(...folders.split('\n').map((line) => line.replace(/\/$/, '')).filter((stamp) => stamp > after).sort().map((stamp) => `sealed:${name}/replaced/${stamp}`));
  }
  from.push(`sealed:${name}/current`);
  await withTempDir(async (dir) => {
    const list = join(dir, 'names');
    if (!(await listAfter(null, list))) throw new Error(`No list of the files of ${name} found`);
    for (const source of from) await run('rclone', ['copy', source, target, '--files-from-raw', list, '--ignore-existing'], { env });
  });
}

if (command === 'list') {
  console.log(await run('restic', ['snapshots']));
} else if (!name || !target || !host) {
  throw new Error('Usage: see the top of restore.mjs; BACKUP_NAME, RESTIC_REPOSITORY and RESTIC_PASSWORD must be set');
} else if (command === 'database') {
  await database();
} else if (command === 'dir') {
  await folder();
} else if (command === 'bucket') {
  await bucket();
} else if (command === 'redis') {
  await takeFile((await copyOf('redis')).id, 'redis', name, target);
} else {
  throw new Error(`Unknown command: ${command}`);
}
