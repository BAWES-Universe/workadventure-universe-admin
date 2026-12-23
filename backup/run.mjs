// One full backup, and the hourly list of keys that lets later deletions be applied to an older dump.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { redact } from './config.mjs';
import { run } from './exec.mjs';
import { dump, keyManifest, restoreTest } from './postgres.mjs';
import { bucketFiles, checkRepository, folderFiles, keepFile, keepFolder, mirrorBucket, openRepository, prune, sealedRemote, snapshots, takeFile, withTempDir } from './store.mjs';

async function attempt(kind, name, work) {
  try {
    return { kind, name, ok: true, ...(await work()) };
  } catch (error) {
    return { kind, name, ok: false, error: redact(error.message).slice(0, 500) };
  }
}

async function database(config, source) {
  return withTempDir(async (dir) => {
    const file = join(dir, 'dump');
    const taken = await dump(source.value, file);
    const bytes = await keepFile(config.name, 'db', source.name, file);
    // Tested on what the repository gives back, not on the file that was sent to it
    const back = join(dir, 'back');
    const latest = (await snapshots(config.name, 'db', source.name)).at(-1);
    await takeFile(latest.id, 'db', source.name, back);
    const { tables } = await restoreTest(back, taken);
    return { bytes, tablesRestored: tables };
  });
}

async function redis(config, source) {
  return withTempDir(async (dir) => {
    const file = join(dir, 'dump.rdb');
    await run('redis-cli', ['-u', source.value, '--rdb', file]);
    await run('redis-check-rdb', [file]);
    return { bytes: await keepFile(config.name, 'redis', source.name, file) };
  });
}

const LISTED = { bucket: bucketFiles, dir: folderFiles };

/** What exists now: every database's keys, and every bucket's and folder's file names. */
export async function exportDeletions(config) {
  await openRepository();
  const items = [];
  for (const source of config.sources.filter((s) => s.kind !== 'redis')) {
    items.push(
      await attempt('deletions', source.name, () =>
        withTempDir(async (dir) => {
          const file = join(dir, 'keys');
          let rows;
          if (source.kind === 'postgres') {
            ({ rows } = await keyManifest(source.value, file));
          } else {
            const names = await LISTED[source.kind](source.value);
            await writeFile(file, names);
            rows = names.split('\n').filter(Boolean).length;
          }
          await keepFile(config.name, 'keys', source.name, file);
          return { rows };
        }),
      ),
    );
  }
  return items;
}

export async function fullBackup(config, settings) {
  await openRepository();
  const sealed = config.filesDest ? await sealedRemote(config.filesDest, process.env.RESTIC_PASSWORD) : null;
  const items = [];
  for (const source of config.sources) {
    const work = {
      postgres: () => database(config, source),
      redis: () => redis(config, source),
      dir: () => keepFolder(config.name, source.name, source.value),
      bucket: () => mirrorBucket(source.name, source.value, sealed, settings),
    }[source.kind];
    items.push(await attempt(source.kind, source.name, work));
  }
  // Listed after the copies: only a list newer than a copy may remove anything from it
  items.push(...(await exportDeletions(config)));
  items.push(await attempt('check', 'repository', async () => (await checkRepository(), {})));
  if (settings) items.push(await attempt('prune', 'repository', async () => (await prune(config.name, settings), {})));
  return items;
}
