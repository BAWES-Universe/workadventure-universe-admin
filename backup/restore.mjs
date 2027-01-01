// Getting things back. See README.md. Nothing here touches a live system unless its address is given.
//   node restore.mjs list
//   node restore.mjs database <name> <empty-database-url> [--until <iso-time>]
//   node restore.mjs bucket <name> <empty-destination> [--until <iso-time>]
//   node restore.mjs dir <name> <empty-folder> [--until <iso-time>]
//   node restore.mjs redis <name> <file> [--until <iso-time>]
// Without --until you get the newest good copy. With it, things as they were before that time.
// Whatever was deleted between the copy and the newest list of what existed (before --until) stays deleted.
//   --apply-deletions  apply them even when they would remove a large share of what was restored
//   --held             use the newest copy and list even if they were held
//   --locked           use the whole copies that a lock protects, when the others are gone or cannot be trusted
//                      (database, dir, redis and list). Needs --until, except for list: what reached the store after
//                      that time, or is named after it, is ignored
// An address can be given as env:NAME, to be read from that variable instead of the command line.
import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rm, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { finished, pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { parseArgs } from 'node:util';
import { DEFAULT_SETTINGS } from './config.mjs';
import { describe, Safe } from './errors.mjs';
import { run, setTimeLimit } from './exec.mjs';
import { dropped } from './guard.mjs';
import { stopOnSignal, takeRunLock, withTempDir } from './lifecycle.mjs';
import { linesOf, readList } from './lists.mjs';
import { ask, reapplyDeletions, restoreDump, serverMajor } from './postgres.mjs';
import { allSnapshots, BEFORE_HELD, bucketCurrent, bucketOld, folderFiles, folderStamp, nothingThere, oldFolders, restoreFolder, sealedRemote, snapshots, stampTime, takeFile, wholeCopiesOf, wholeFolder, wholeRemote } from './store.mjs';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { until: { type: 'string' }, held: { type: 'boolean', default: false }, locked: { type: 'boolean', default: false }, 'apply-deletions': { type: 'boolean', default: false } },
});
const [command, name, address] = positionals;
const target = address?.startsWith('env:') ? process.env[address.slice(4)] : address;
const force = values['apply-deletions'];
const host = process.env.BACKUP_NAME;
const until = values.until ? Date.parse(values.until) : Infinity;

const settings = await readFile(join(process.env.BACKUP_STATE_DIR || '/state', 'settings.json'), 'utf8')
  .then((text) => ({ ...DEFAULT_SETTINGS, ...JSON.parse(text) }))
  .catch(() => DEFAULT_SETTINGS);

const wholeCopies = () => wholeRemote(process.env.BACKUP_FILES_DEST, host, process.env.RESTIC_PASSWORD);

/** The newest whole copy of `kind` before --until and not older than `after`. The repository is not asked at all. */
async function newestWhole(kind, after) {
  const env = await wholeCopies();
  // Both the name and the store's own time of upload: a name can be chosen by whoever holds the key, that time cannot,
  // and a copy named by a clock that ran ahead must not stand in front of newer ones
  const file = (await wholeCopiesOf(env, kind, name))
    .filter((copy) => copy.file.endsWith('.gz') && copy.uploaded <= until)
    .map((copy) => copy.file)
    .filter((named) => stampTime(named.slice(0, -3)) <= until && stampTime(named.slice(0, -3)) >= after)
    .sort()
    .at(-1);
  if (!file) return undefined;
  const fetch = async (dir) => {
    const packed = join(dir, file);
    await run('rclone', ['copyto', `${wholeFolder(kind, name)}/${file}`, packed], { env });
    return packed;
  };
  const into = async (path, unpack) => {
    await withTempDir(async (dir) => unpack(await fetch(dir), path));
  };
  return {
    time: new Date(stampTime(file.slice(0, -3))).toISOString(),
    short_id: 'locked',
    save: (path) => into(path, (packed, to) => pipeline(createReadStream(packed), createGunzip(), createWriteStream(to, { mode: 0o600 }))),
    unpack: (folder) => into(folder, (packed, to) => run('tar', ['-xzf', packed, '-C', to])),
  };
}

/** The newest copy of `kind` before --until and not older than `after`: a good one, unless --held. */
async function newest(kind, after = 0) {
  if (values.locked) return newestWhole(kind, after);
  const all = (await snapshots(host, kind, name)).filter((s) => Date.parse(s.time) <= until && Date.parse(s.time) >= after);
  const usable = (chosen) => chosen && { ...chosen, save: (path) => takeFile(chosen.id, kind, name, path), unpack: (folder) => restoreFolder(chosen, folder) };
  if (values.held) return usable(all.at(-1));
  const chosen = all.filter((s) => s.state === 'good').at(-1);
  const newer = all.filter((s) => s.state === 'held' && (!chosen || Date.parse(s.time) > Date.parse(chosen.time)));
  // A database copy starts as held and becomes good once tested: only one with no good twin is worth a word
  const unmatched = newer.filter((s) => s.time !== chosen?.time);
  if (unmatched.length) console.log(`${unmatched.length} newer ${kind} copies are held (the source had far less, or a test failed). --held uses them.`);
  return usable(chosen);
}

async function copyOf(kind) {
  const chosen = await newest(kind);
  if (!chosen) throw new Safe(`no good ${kind} copy of ${name} found`);
  console.log(`Using the copy of ${chosen.time} (${chosen.short_id})`);
  return chosen;
}

/**
 * The list of what existed, saved to `file`. Only a list taken after the copy says anything about deletions: an
 * older one would not know what was added in between, and would remove it. False when there is none.
 */
async function listAfter(kind, copy, file) {
  const list = await newest(`keys-${kind}`, copy ? Date.parse(copy.time) : 0);
  if (!list) return false;
  console.log(`Applying deletions up to ${list.time}`);
  await list.save(file);
  return true;
}

async function namesIn(file, kind) {
  const names = new Set();
  await readList(file, { kind, name }, (line) => names.add(line));
  return names;
}

function refuse(what) {
  console.log(`STOPPED: ${what}`);
  console.log('That looks like a list made after the data was lost. To restore things as they were before, run again into an empty place with --until <time of the loss>.');
  console.log('If those things really were deleted, run again with --apply-deletions.');
  process.exitCode = 1;
}

async function database() {
  const count = `SELECT count(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema')`;
  if ((await ask(target, count))[0] !== '0') throw new Safe('that database is not empty; restore into a new, empty database');
  const major = await serverMajor(target);
  await withTempDir(async (dir) => {
    const copy = await copyOf('db');
    const file = join(dir, 'dump');
    await copy.save(file);
    await restoreDump(target, file, major);
    await rm(file);
    // A restore is not finished until what people deleted is deleted again
    const list = join(dir, 'keys');
    if (!(await listAfter('postgres', copy, list))) return console.log('Nothing is known to have been deleted since that copy.');
    const { removed, refused, keptBack, lost, notCovered } = await reapplyDeletions(target, list, name, { maxShare: settings.dropPercent, force });
    if (refused) return refuse(`the list would remove this much of what was just restored, so nothing was removed: ${JSON.stringify(removed)}`);
    if (lost.length) {
      console.log(`STOPPED: removing what was deleted would take along rows that still exist (${lost.join(', ')}), so nothing was removed.`);
      process.exitCode = 1;
      return;
    }
    console.log(`Deleted since that copy, removed again: ${JSON.stringify(removed)}`);
    if (Object.keys(keptBack).length) {
      console.log(`NOT REMOVED, although deleted since: ${JSON.stringify(keptBack)}. In this copy something that still exists depends on them (what was passed to a new owner since, say). Sort these out by hand.`);
      process.exitCode = 1;
    }
    if (notCovered.length) console.log(`Not covered (no unique key): ${notCovered.join(', ')}`);
  });
}

async function folder() {
  await mkdir(target, { recursive: true });
  if ((await readdir(target)).length) throw new Safe('that folder is not empty');
  const copy = await copyOf('dir');
  // Into the folder itself, not under the full path it was copied from
  await copy.unpack(target);
  await withTempDir(async (dir) => {
    const list = join(dir, 'names');
    if (!(await listAfter('dir', copy, list))) return console.log('Nothing is known to have been deleted since that copy.');
    const kept = await namesIn(list, 'dir');
    const files = await folderFiles(target);
    const gone = files.filter((file) => !kept.has(file));
    if (!force && dropped(files.length, files.length - gone.length, settings.dropPercent)) return refuse(`the list would remove ${gone.length} of ${files.length} files, so none were removed`);
    for (const file of gone) await unlink(Buffer.concat([Buffer.from(`${target}/`), Buffer.from(file, 'latin1')]));
    console.log(`Deleted since that copy, removed again: ${gone.length} files`);
  });
}

async function emptyDestination() {
  const found = await run('rclone', ['lsf', '--max-depth', '1', target]).catch(nothingThere);
  if (found.trim()) throw new Safe('that destination is not empty');
}

async function bucket() {
  await emptyDestination();
  const env = await sealedRemote(process.env.BACKUP_FILES_DEST, process.env.RESTIC_PASSWORD);
  // Versions replaced after --until are how things were then. What a held run changed is, unless --held, how things
  // still are. Earliest first, then the current copy fills the rest
  const after = values.until ? folderStamp(new Date(until)) : null;
  const older = [];
  for (const kind of ['replaced', BEFORE_HELD]) {
    const wanted = (stamp) => (kind === BEFORE_HELD && !values.held) || (after !== null && stamp > after);
    older.push(...(await oldFolders(host, name, env, kind)).filter(wanted).map((stamp) => ({ kind, stamp })));
  }
  older.sort((a, b) => a.stamp.localeCompare(b.stamp));
  const from = [...older.map(({ kind, stamp }) => bucketOld(host, name, kind, stamp)), bucketCurrent(host, name)];
  await withTempDir(async (dir) => {
    const list = join(dir, 'list');
    if (!(await listAfter('bucket', null, list))) throw new Safe(`no good list of the files of ${name} found`);
    const kept = await namesIn(list, 'bucket');
    if (kept.size === 0) return console.log('The list says there were no files.');
    if (!values.until) {
      const current = join(dir, 'current');
      await run('rclone', ['lsf', '-R', '--files-only', bucketCurrent(host, name)], { env, stdoutFile: current });
      let total = 0;
      let listed = 0;
      for await (const file of linesOf(current)) {
        if (!file) continue;
        total++;
        if (kept.has(file)) listed++;
      }
      if (!force && dropped(total, listed, settings.dropPercent)) return refuse(`the list would leave out ${total - listed} of ${total} files, so none were restored`);
    }
    const names = join(dir, 'names');
    const out = createWriteStream(names, { mode: 0o600 });
    for (const file of kept) if (!out.write(`${file}\n`)) await once(out, 'drain');
    out.end();
    await finished(out);
    // Which listed files the copy holds at all: one added after the copy was made was never in it
    const inCopy = new Set();
    const part = join(dir, 'part');
    for (const source of from) {
      await run('rclone', ['lsf', '-R', '--files-only', source], { env, stdoutFile: part }).catch(nothingThere);
      for await (const file of linesOf(part)) if (kept.has(file)) inCopy.add(file);
      await run('rclone', ['copy', source, target, '--files-from-raw', names, '--ignore-existing'], { env }).catch(nothingThere);
    }
    // Copying nothing is no error to rclone: what is there afterwards is what says it worked
    const there = join(dir, 'there');
    await run('rclone', ['lsf', '-R', '--files-only', target], { stdoutFile: there }).catch(nothingThere);
    const back = new Set();
    for await (const file of linesOf(there)) if (kept.has(file)) back.add(file);
    const lost = [...inCopy].filter((file) => !back.has(file)).length;
    if (!back.size || lost) {
      throw new Safe(`only ${back.size} of ${kept.size} listed files of ${name} came back. Check that BACKUP_FILES_DEST and BACKUP_NAME are what the copy was made with`);
    }
    if (back.size < kept.size) console.log(`WARNING: ${kept.size - back.size} listed files were added after the copy was made, are not in it and did not come back.`);
    console.log(`Restored the files of ${name}`);
  });
}

stopOnSignal();
try {
  if (values.until && Number.isNaN(until)) throw new Safe('--until needs a time like 2026-12-23T14:00:00Z');
  setTimeLimit(settings.commandMinutes);
  if (command === 'list') {
    console.log(values.locked ? await run('rclone', ['lsf', '-R', '--files-only', 'sealed:'], { env: await wholeCopies() }) : await allSnapshots());
  } else if (!['database', 'dir', 'bucket', 'redis'].includes(command) || !name || !target || !host) {
    throw new Safe('usage: see the top of restore.mjs; BACKUP_NAME, RESTIC_REPOSITORY and RESTIC_PASSWORD must be set');
  } else if (values.locked && command === 'bucket') {
    throw new Safe('uploaded files have no locked copy');
  } else if (values.locked && !values.until) {
    throw new Safe('--locked needs --until: a time before anyone could have tampered with the copies');
  } else {
    // A backup that is running finishes first
    const release = await takeRunLock(host);
    try {
      if (command === 'database') await database();
      else if (command === 'dir') await folder();
      else if (command === 'bucket') await bucket();
      else await (await copyOf('redis')).save(target);
    } finally {
      await release();
    }
  }
} catch (error) {
  console.error(`Restore failed: ${describe(error)}`);
  process.exitCode = 1;
}
