// One full backup, and the hourly lists that let later deletions be applied to an older copy.
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, Safe } from './errors.mjs';
import { dropped, enoughSpace, judge, roomFor, SMALL } from './guard.mjs';
import { withTempDir } from './lifecycle.mjs';
import { linesOf, writeList } from './lists.mjs';
import { databaseBytes, dump, keyList, restoreTest } from './postgres.mjs';
import { redisCopy } from './redis.mjs';
import { bucketFiles, checkRepository, folderFiles, keepFile, keepFolder, keepWhole, keepWholeFolder, lockHolds, mirrorBucket, openRepository, prune, sealedRemote, setAside, snapshots, takeFile, wholeRemote } from './store.mjs';

async function attempt(item, work) {
  try {
    return { ...item, ok: true, ...(await work()) };
  } catch (error) {
    return { ...item, ok: false, error: describe(error).slice(0, 500) };
  }
}

// Held is a failure the person must see, and not one that trying again would mend
// `at` says when the held copy or list was taken, so an accept can tell what it had covered
const unless = (why, at, result) => (why ? { ...result, ok: false, held: true, at, error: why } : result);

async function database(config, source, settings, { whole }) {
  await enoughSpace(await databaseBytes(source.value));
  return withTempDir(async (dir) => {
    const file = join(dir, 'dump');
    const taken = await dump(source.value, file);
    const why = judge(await snapshots(config.name, 'db', source.name), taken.rows, settings);
    const copy = { kind: 'db', name: source.name, count: taken.rows, takenAt: taken.takenAt };
    const { bytes, id } = await keepFile(config.name, { ...copy, state: 'held' }, file);
    await rm(file);
    // Tested on what the repository gives back, not on the file that was sent to it
    const back = join(dir, 'back');
    await takeFile(id, 'db', source.name, back);
    const { tables } = await restoreTest(back, taken);
    // Only now is it a good copy. The same bytes again cost next to nothing to store
    if (!why) {
      await keepFile(config.name, { ...copy, state: 'good' }, back);
      await keepWhole(whole, 'db', source.name, taken.takenAt, back, dir);
    }
    return unless(why, taken.takenAt, { bytes, rows: taken.rows, tablesRestored: tables });
  });
}

async function redis(config, source, settings, { whole }) {
  return withTempDir(async (dir) => {
    const file = join(dir, 'dump.rdb');
    const takenAt = new Date().toISOString();
    const keys = await redisCopy(source.value, file);
    const copies = await snapshots(config.name, 'redis', source.name);
    const last = copies.filter((copy) => copy.state === 'good').at(-1);
    // Keys come and go all day; only losing all of them says something
    const why = last?.count >= SMALL && keys === 0 ? judge(copies, keys, settings) : null;
    const { bytes } = await keepFile(config.name, { kind: 'redis', name: source.name, state: why ? 'held' : 'good', count: keys, takenAt }, file);
    if (!why) await keepWhole(whole, 'redis', source.name, takenAt, file, dir);
    return unless(why, takenAt, { bytes });
  });
}

async function folder(config, source, settings, { whole }) {
  const takenAt = new Date().toISOString();
  const count = (await folderFiles(source.value)).length;
  // Counted before anything is read, so that a loss during either reading shows against it
  const regular = (await folderFiles(source.value, ['-type', 'f'])).length;
  const why = judge(await snapshots(config.name, 'dir', source.name), count, settings);
  const copy = { kind: 'dir', name: source.name, count, takenAt };
  // Held first: a folder that could not all be read ends here, and is never what a restore picks
  const result = await keepFolder(config.name, { ...copy, state: 'held' }, source.value);
  // Only read to the end is it a good copy. Unchanged files are not read or stored again
  if (!why) {
    // Something could not be read, or the folder was emptied while it was copied: what was stored under `good` is not one
    const partial = async (error) => {
      await setAside(config.name, 'dir', source.name, takenAt);
      throw error;
    };
    const saved = await keepFolder(config.name, { ...copy, state: 'good' }, source.value).catch(partial);
    if (dropped(regular, saved.files, settings.dropPercent)) await partial(new Safe(`the folder was emptied while it was copied: ${saved.files} of ${regular} files were saved`));
    // The archive is made on the work space: at most the files themselves and a header for each
    await roomFor(result.bytes + 1024 * result.files);
    await withTempDir((dir) => keepWholeFolder(whole, source.name, takenAt, source.value, dir, { count, percent: settings.dropPercent }));
  }
  return unless(why, takenAt, result);
}

async function bucket(config, source, settings, { sealed }) {
  const takenAt = new Date().toISOString();
  const count = await withTempDir((dir) => bucketFiles(source.value, join(dir, 'files')));
  const why = judge(await snapshots(config.name, 'keys-bucket', source.name), count, settings);
  return unless(why, takenAt, await mirrorBucket(config.name, source.name, source.value, sealed, { additive: Boolean(why) }));
}

const COPY = { postgres: database, redis, dir: folder, bucket };

async function list(config, source, settings, { whole }) {
  return withTempDir(async (dir) => {
    const file = join(dir, 'list');
    const takenAt = new Date().toISOString();
    const head = { kind: source.kind, name: source.name, takenAt };
    let count;
    if (source.kind === 'postgres') {
      count = await keyList(source.value, file, head);
    } else if (source.kind === 'dir') {
      const names = await folderFiles(source.value);
      count = await writeList(file, head, async (add) => {
        for (const name of names) await add(name);
      });
    } else {
      const names = join(dir, 'names');
      await bucketFiles(source.value, names);
      count = await writeList(file, head, async (add) => {
        for await (const name of linesOf(names)) if (name) await add(name);
      });
    }
    const kind = `keys-${source.kind}`;
    const why = judge(await snapshots(config.name, kind, source.name), count, settings);
    await keepFile(config.name, { kind, name: source.name, state: why ? 'held' : 'good', count, takenAt }, file);
    if (!why) await keepWhole(whole, kind, source.name, takenAt, file, dir);
    return unless(why, takenAt, { rows: count });
  });
}

/** What exists now: every database's keys, and every bucket's and folder's file names. */
export async function exportDeletions(config, settings, sources = config.sources) {
  await openRepository(config.stateDir);
  const whole = await wholeRemote(config.filesDest, config.name, process.env.RESTIC_PASSWORD);
  const items = [];
  for (const source of sources.filter((s) => s.kind !== 'redis')) {
    items.push(await attempt({ kind: 'deletions', of: source.kind, name: source.name }, () => list(config, source, settings, { whole })));
  }
  return items;
}

export const sourceKey = (source) => `${source.kind}:${source.name}`;
/** The source an item is about, or null for one about the whole run. */
export const itemKey = (item) => (item.kind === 'deletions' ? `${item.of}:${item.name}` : COPY[item.kind] ? `${item.kind}:${item.name}` : null);

/**
 * `settings` null means Orbit's were never read: the copies are made with the recommended limits and nothing is
 * removed. `only` (source keys) redoes just those; `previous` is the last run's items, which the rest keep.
 */
export async function fullBackup(config, settings, { defaults, only, previous = [] }) {
  const limits = settings ?? defaults;
  await openRepository(config.stateDir);
  const sealed = await sealedRemote(config.filesDest, process.env.RESTIC_PASSWORD);
  const whole = await wholeRemote(config.filesDest, config.name, process.env.RESTIC_PASSWORD);
  const chosen = config.sources.filter((source) => !only || only.has(sourceKey(source)));
  const items = [];
  for (const source of chosen) {
    items.push(await attempt({ kind: source.kind, name: source.name }, () => COPY[source.kind](config, source, limits, { sealed, whole })));
  }
  // Listed after the copies: only a list newer than a copy may remove anything from it
  const lists = await exportDeletions(config, limits, chosen);
  // A bucket is judged on its lists, so its held time is that of the list: an accept up to then covers it
  for (const item of items.filter((i) => i.kind === 'bucket' && i.held)) {
    item.at = lists.find((list) => list.of === 'bucket' && list.name === item.name && list.held)?.at ?? item.at;
  }
  items.push(...lists);
  if (only) {
    const redone = new Set(chosen.map(sourceKey));
    // `carried`: from an earlier run, so it says nothing about how fresh anything is now
    items.unshift(...previous.filter((item) => itemKey(item) && !redone.has(itemKey(item))).map((item) => ({ ...item, carried: true })));
  }
  const check = await attempt({ kind: 'check', name: 'repository' }, async () => (await checkRepository(), {}));
  items.push(check);
  // Only a remote can be locked; a plain folder as a destination has nothing to ask
  if (/^[^/]+:/.test(config.filesDest)) {
    items.push(await attempt({ kind: 'check', name: 'lock' }, async () => {
      if (!(await lockHolds(whole, new Date().toISOString()))) throw new Safe('the whole copies can be deleted: the lock rule is missing or does not cover them');
      return {};
    }));
  }
  // Nothing is removed on the word of a repository that does not check out, or for a source with anything wrong
  if (settings && check.ok) {
    const wrong = new Set(items.filter((item) => !item.ok).map(itemKey));
    const healthy = config.sources.filter((source) => !wrong.has(sourceKey(source)));
    items.push(await attempt({ kind: 'prune', name: 'repository' }, async () => (await prune(config.name, settings, healthy, { sealed, whole }), {})));
  }
  return items;
}
