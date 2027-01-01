// Where the copies are kept. Database dumps, lists and folders go into a restic repository (encrypted and
// deduplicated by restic). Buckets are mirrored file by file through rclone's encryption.
//
// Every restic copy is tagged `good` or `held`. Only good ones count towards what is kept. A database copy is good
// only after it has been restored and counted, a folder copy only after what it holds has been counted; any copy of a
// source that suddenly has far less is held.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { LOCK_REFUSED, Safe, SHRANK } from './errors.mjs';
import { run } from './exec.mjs';
import { dropped } from './guard.mjs';
import { withTempDir } from './lifecycle.mjs';
import { linesOf } from './lists.mjs';

// Waits for another run's lock instead of failing on it
const restic = (args, options = {}) => run('restic', ['--retry-lock', '30m', ...args], { ...options, env: { TZ: 'UTC', ...options.env } });

/**
 * Opens the repository, making it the first time only. Once it has been seen, one that cannot be opened is a failure:
 * an emptied destination must not be quietly filled with a new, empty one.
 */
export async function openRepository(stateDir) {
  const marker = stateDir && join(stateDir, 'repository');
  const fingerprint = createHash('sha256').update(process.env.RESTIC_REPOSITORY).digest('hex');
  const seen = marker && (await readFile(marker, 'utf8').catch(() => '')) === fingerprint;
  try {
    await restic(['cat', 'config']);
  } catch (error) {
    if (seen) throw new Safe(`the copies that were here cannot be opened, and no new set is made in their place: ${error.message}`);
    await restic(['init']);
  }
  // Only locks left by a run that died; one still in use stays
  await restic(['unlock']);
  if (marker) await writeFile(marker, fingerprint);
}

const stamp = (takenAt) => takenAt.slice(0, 19).replace('T', ' ');
const labels = ({ kind, name, state, count, takenAt }) => ['--tag', `${kind},name-${name},${state},count-${count}`, '--time', stamp(takenAt)];
const summaryOf = (out) => out.split('\n').filter(Boolean).map((line) => JSON.parse(line)).find((line) => line.message_type === 'summary');

export async function keepFile(host, copy, file) {
  const out = await restic(['backup', '--json', '--host', host, ...labels(copy), '--stdin', '--stdin-filename', `${copy.name}.${copy.kind}`], { stdinFile: file });
  return { bytes: (await stat(file)).size, id: summaryOf(out).snapshot_id };
}

export async function keepFolder(host, copy, path) {
  const summary = summaryOf(await restic(['backup', '--json', '--host', host, ...labels(copy), path]));
  return { id: summary?.snapshot_id, files: summary?.total_files_processed, bytes: summary?.total_bytes_processed };
}

/** How many files, links and the like a folder copy holds: everything in it but the directories. */
export async function filesIn(id) {
  return withTempDir(async (dir) => {
    const file = join(dir, 'held');
    await restic(['ls', '--json', id], { stdoutFile: file });
    let count = 0;
    for await (const line of linesOf(file)) {
      if (!line) continue;
      const entry = JSON.parse(line);
      if ((entry.struct_type ?? entry.message_type) === 'node' && entry.type !== 'dir') count += 1;
    }
    return count;
  });
}

/** From held to good in one step, so that a copy nobody has looked into is never taken for a good one. */
export const markGood = (id) => restic(['tag', '--add', 'good', '--remove', 'held', id]);

/** Only a completed, held copy has an acceptance time. Keep the capture timestamp unchanged. */
export async function markHeld(id) {
  const at = new Date().toISOString();
  await restic(['tag', '--add', `held-at-${at}`, id]);
  return at;
}

/** Oldest first. `state` left out means good and held alike. */
export async function snapshots(host, kind, name, state) {
  const list = JSON.parse(await restic(['snapshots', '--json', '--host', host, '--tag', `${kind},name-${name}`])) ?? [];
  return list
    .map((s) => ({ ...s, heldAt: s.tags.find((tag) => tag.startsWith('held-at-'))?.slice('held-at-'.length), state: s.tags.includes('good') ? 'good' : 'held', count: Number(s.tags.find((tag) => tag.startsWith('count-'))?.slice(6)) }))
    .filter((s) => !state || s.state === state)
    .sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
}

export async function takeFile(id, kind, name, file) {
  await restic(['dump', id, `/${name}.${kind}`], { stdoutFile: file });
}

export const restoreFolder = (snapshot, target) => restic(['restore', `${snapshot.id}:${snapshot.paths[0]}`, '--target', target]);
export const allSnapshots = () => restic(['snapshots']);
export const checkRepository = () => restic(['check', '--read-data-subset=10%']);

/** The longest any copy is kept, in days. */
export const keptDays = (s) => Math.max(s.keepDaily, s.keepWeekly * 7, s.keepMonthly * 31, s.minimumDays);

const KINDS = { postgres: ['db', 'keys-postgres'], redis: ['redis'], dir: ['dir', 'keys-dir'], bucket: ['keys-bucket'] };

/**
 * Removes old copies of the sources given, which must be those with nothing wrong tonight. The newest good copy of each
 * is never removed, whatever the settings, and nothing younger than `minimumDays`.
 */
export async function prune(host, settings, sources, { sealed, whole }, now = new Date()) {
  const before = (days) => new Date(now.getTime() - days * 86_400_000);
  const floor = settings.minimumDays ? ['--keep-within', `${settings.minimumDays}d`] : [];
  const keep = ['--keep-last', '1', '--keep-daily', String(settings.keepDaily), '--keep-weekly', String(settings.keepWeekly), '--keep-monthly', String(settings.keepMonthly), ...floor];
  const aside = ['--keep-last', '1', '--keep-within', `${Math.max(settings.keepDaily, settings.minimumDays)}d`];
  const forget = (tags, rules) => restic(['forget', '--host', host, '--group-by', 'host', '--tag', tags, ...rules]);
  // A whole copy that cannot be removed is said, after everything else has been tidied
  const failed = [];
  const age = (kind, name) => whole && ageWhole(whole, kind, name, before(Math.max(settings.wholeDays, settings.minimumDays))).catch((error) => failed.push(error));
  for (const source of sources) {
    for (const kind of KINDS[source.kind]) {
      await forget(`${kind},name-${source.name},good`, kind.startsWith('keys') ? ['--keep-hourly', '48', ...keep] : keep);
      await forget(`${kind},name-${source.name},held`, aside);
      await age(kind, source.name);
    }
    if (source.kind === 'bucket') await ageReplaced(host, source.name, sealed, before(keptDays(settings)));
  }
  await age('check', 'lock');
  // Nothing unused is left behind: what a copy held goes when the copy does, also where it shared a file with others.
  // Only so much is rewritten in one night, so that this ends in time and what is left is taken up the next night
  if (sources.length) await restic(['prune', '--max-unused', '0', '--max-repack-size', `${settings.repackGigabytes}G`]);
  if (failed.length) throw failed[0];
}

/** The environment of an rclone remote called `sealed:` that encrypts names and contents on their way to `dest`. */
export async function sealedRemote(dest, password) {
  const obscured = (await run('rclone', ['obscure', '-'], { input: password })).trim();
  return { RCLONE_CONFIG_SEALED_TYPE: 'crypt', RCLONE_CONFIG_SEALED_REMOTE: dest, RCLONE_CONFIG_SEALED_PASSWORD: obscured };
}

/** A time as a folder name that sorts in time order. */
export const folderStamp = (date) => date.toISOString().replace(/[:.]/g, '-');
export const stampTime = (stamp) => Date.parse(stamp.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z/, 'T$1:$2:$3.$4Z'));

/*
 * Whole copies, one file each, beside the repository: the ones a lock can protect. The repository shares stored pieces
 * between its copies, so a lock that goes by age would still let old pieces that new copies need be deleted.
 */
export const wholeRemote = (filesDest, host, password) => sealedRemote(`${filesDest}/${host}/locked`, password);
export const wholeFolder = (kind, name) => `sealed:${kind}/${name}`;
/** The whole copies there are, each with the store's own time of upload. A name can be chosen; that time cannot. */
export async function wholeCopiesOf(env, kind, name) {
  const listed = await run('rclone', ['lsjson', '--files-only', '--use-server-modtime', wholeFolder(kind, name)], { env }).catch(nothingThere);
  return JSON.parse(listed || '[]').map((found) => ({ file: found.Name, uploaded: Date.parse(found.ModTime) }));
}
const wholeName = (takenAt) => `${folderStamp(new Date(takenAt))}.gz`;

async function send(env, kind, name, file) {
  await run('rclone', ['copyto', file, `${wholeFolder(kind, name)}/${basename(file)}`], { env });
  // Read back in full: for a large file the store may keep no checksum, and nothing else ever reads this copy
  await run('rclone', ['check', dirname(file), wholeFolder(kind, name), '--download', '--one-way', '--include', `/${basename(file)}`], { env });
  await rm(file);
}

/** `file` compressed and kept whole. `dir` is a work folder. */
export async function keepWhole(env, kind, name, takenAt, file, dir) {
  const packed = join(dir, wholeName(takenAt));
  await pipeline(createReadStream(file), createGzip(), createWriteStream(packed, { mode: 0o600 }));
  await send(env, kind, name, packed);
}

/**
 * A folder as one archive. tar is given the names rather than left to walk the folder, so that one which goes away
 * before it is packed is a failure (2) and never a silent gap. `count` is how many files the run began with.
 */
export async function keepWholeFolder(env, name, takenAt, path, dir, { count, percent }) {
  const packed = join(dir, wholeName(takenAt));
  const files = (await folderFiles(path)).length;
  if (dropped(count, files, percent)) throw new Safe(`the folder was emptied while it was copied: ${files} of ${count} files were left to pack`);
  const names = join(dir, 'names');
  await findUnder(path, [], names);
  // GNU tar ends with 1 when a file changed while it was read, which a folder in use does. One that shrank is not whole,
  // and its line must not be crowded out of what is kept of tar's words: it is the only warning left on
  const quiet = ['--warning=none', '--warning=file-shrank'];
  await run('tar', ['-czf', packed, ...quiet, '-C', path, '--no-recursion', '--null', '--verbatim-files-from', '-T', names]).catch((error) => {
    if (!error.message.startsWith('tar exited 1:') || error.message.includes(SHRANK)) throw error;
  });
  await send(env, 'dir', name, packed);
}

const refusedByLock = (error) => error.message.endsWith(LOCK_REFUSED);

/**
 * Whether the destination's lock refuses to delete a whole copy. Tried on a file of no worth, kept beside them. A delete
 * that fails for any other reason proves nothing and is thrown.
 */
export async function lockHolds(env, takenAt) {
  const file = `${wholeFolder('check', 'lock')}/${folderStamp(new Date(takenAt))}`;
  await run('rclone', ['rcat', file], { env, input: takenAt });
  try {
    await run('rclone', ['deletefile', file], { env });
  } catch (error) {
    if (refusedByLock(error)) return true;
    throw new Safe(`the lock could not be checked: ${error.message}`);
  }
  return false;
}

/**
 * Removes whole copies made before `cutoff`, never the newest, so a source that has been failing for long keeps its
 * last one. In the order they reached the store, which is what the lock goes by: once it holds one it holds all that
 * came after, and they wait for a later night.
 */
async function ageWhole(env, kind, name, cutoff) {
  const folder = wholeFolder(kind, name);
  const copies = (await wholeCopiesOf(env, kind, name)).sort((a, b) => a.uploaded - b.uploaded);
  for (const { file, uploaded } of copies.slice(0, -1)) {
    if (uploaded >= cutoff.getTime()) return;
    try {
      await run('rclone', ['deletefile', `${folder}/${file}`], { env });
    } catch (error) {
      if (refusedByLock(error)) return;
      throw new Safe(`old whole copies could not be removed: ${error.message}`);
    }
  }
}

const place = (host, name) => `sealed:${host}/${name}`;

/** For a listing that failed only because there is nothing there yet. Any other failure is thrown on. */
export function nothingThere(error) {
  if (error.message.includes('not found')) return '';
  throw error;
}

/** The names of the folders of versions replaced by earlier runs. */
export async function oldFolders(host, name, env, kind = 'replaced') {
  const out = await run('rclone', ['lsf', '--dirs-only', `${place(host, name)}/${kind}`], { env }).catch(nothingThere);
  return out.split('\n').map((line) => line.replace(/\/$/, '')).filter((line) => /^\d{4}-\d{2}-\d{2}T/.test(line)).sort();
}

async function ageReplaced(host, name, env, cutoff) {
  for (const folder of await oldFolders(host, name, env)) {
    if (folder < folderStamp(cutoff)) await run('rclone', ['purge', `${place(host, name)}/replaced/${folder}`], { env });
  }
}

/** Writes a bucket's file names to `file`, one a line, and returns how many. */
export async function bucketFiles(source, file) {
  await run('rclone', ['lsf', '-R', '--files-only', source], { stdoutFile: file });
  let count = 0;
  for await (const line of linesOf(file)) if (line) count++;
  return count;
}

/** Everything under a folder that passes `rules`, NUL after each, written to `file` exactly as the disk names it. */
const findUnder = (path, rules, file) => run('find', ['.', '-mindepth', '1', ...rules, '-print0'], { cwd: path, stdoutFile: file });

/**
 * The names of a folder's files, relative to the folder. A name is not always valid UTF-8, so each is one character a
 * byte (latin1): `Buffer.from(name, 'latin1')` gives the name on disk back.
 */
export async function folderFiles(path) {
  return withTempDir(async (dir) => {
    const file = join(dir, 'files');
    await findUnder(path, ['!', '-type', 'd'], file);
    return (await readFile(file, 'latin1')).split('\0').filter(Boolean).map((name) => name.slice(2)).sort();
  });
}

const SAMPLE = 20;
async function sampleOf(list, file) {
  const sample = [];
  let seen = 0;
  for await (const line of linesOf(list)) {
    if (!line) continue;
    if (sample.length < SAMPLE) sample.push(line);
    else if (Math.random() * (seen + 1) < SAMPLE) sample[Math.floor(Math.random() * SAMPLE)] = line;
    seen++;
  }
  await writeFile(file, sample.map((line) => `${line}\n`).join(''), { mode: 0o600 });
}

/**
 * Check the files in an isolated encrypted folder before publishing. Only a checked, complete set may replace
 * current. A held set adds files, with changed versions saved where the default restore will still read them.
 */
export async function mirrorBucket(host, name, source, env, { initial, assess, now = new Date() }) {
  return withTempDir(async (dir) => {
    const list = join(dir, 'files');
    const count = await bucketFiles(source, list);
    const root = place(host, name);
    const staged = `${root}/staging/${randomUUID()}`;
    try {
      await run('rclone', ['mkdir', staged], { env });
      await run('rclone', ['copy', source, staged], { env });
      const { bytes, count: files } = JSON.parse(await run('rclone', ['size', '--json', staged], { env }));
      if (!Number.isSafeInteger(files) || files < 0) throw new Safe('the staged files could not be counted');
      const why = initial || assess(count) || assess(files);
      if (count > 0) {
        await run('rclone', ['cryptcheck', source, staged, '--one-way', '--files-from-raw', list], { env });
        const sample = join(dir, 'sample');
        await sampleOf(list, sample);
        await run('rclone', ['check', source, staged, '--download', '--one-way', '--files-from-raw', sample], { env });
      }
      const aside = `${root}/${why ? BEFORE_HELD : 'replaced'}/${folderStamp(now)}`;
      await run('rclone', [why ? 'copy' : 'sync', staged, bucketCurrent(host, name), '--backup-dir', aside], { env });
      if (!why) await run('rclone', ['move', `${root}/${BEFORE_HELD}`, `${root}/replaced`, '--delete-empty-src-dirs'], { env }).catch(nothingThere);
      return { files, bytes, why };
    } finally {
      await run('rclone', ['purge', staged], { env }).catch(nothingThere);
    }
  });
}

export const bucketCurrent = (host, name) => `${place(host, name)}/current`;
export const BEFORE_HELD = 'before-held';
export const bucketOld = (host, name, kind, folder) => `${place(host, name)}/${kind}/${folder}`;
