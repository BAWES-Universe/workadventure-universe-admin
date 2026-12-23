// Where the copies are kept. Database dumps, key lists and folders go into a restic repository (encrypted and
// deduplicated by restic). Buckets are mirrored file by file through rclone's encryption.
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { run } from './exec.mjs';

export async function withTempDir(work) {
  const dir = await mkdtemp(join(tmpdir(), 'backup-'));
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function openRepository() {
  try {
    await run('restic', ['cat', 'config']);
  } catch {
    // Fails on its own when a repository is already there (a wrong password says so here)
    await run('restic', ['init']);
  }
  // Only locks left by a run that died; one still in use stays
  await run('restic', ['unlock']);
}

const tags = (kind, name) => ['--tag', kind, '--tag', name];

export async function keepFile(host, kind, name, file) {
  await run('restic', ['backup', '--host', host, ...tags(kind, name), '--stdin', '--stdin-filename', `${name}.${kind}`], { stdinFile: file });
  return (await stat(file)).size;
}

export async function snapshots(host, kind, name) {
  const list = JSON.parse(await run('restic', ['snapshots', '--json', '--host', host, '--tag', `${kind},${name}`]));
  return (list ?? []).sort((a, b) => a.time.localeCompare(b.time));
}

export async function takeFile(snapshot, kind, name, file) {
  await run('restic', ['dump', snapshot, `/${name}.${kind}`], { stdoutFile: file });
}

export async function keepFolder(host, name, path) {
  const out = await run('restic', ['backup', '--json', '--host', host, ...tags('dir', name), path]);
  const summary = out.split('\n').filter(Boolean).map((line) => JSON.parse(line)).find((line) => line.message_type === 'summary');
  return { files: summary?.total_files_processed, bytes: summary?.total_bytes_processed };
}

export async function checkRepository() {
  await run('restic', ['check', '--read-data-subset=10%']);
}

export async function prune(host, settings) {
  const keep = ['--keep-daily', String(settings.keepDaily), '--keep-weekly', String(settings.keepWeekly), '--keep-monthly', String(settings.keepMonthly)];
  const base = ['forget', '--host', host, '--group-by', 'host,tags'];
  for (const kind of ['db', 'dir', 'redis']) await run('restic', [...base, '--tag', kind, ...keep]);
  await run('restic', [...base, '--tag', 'keys', '--keep-hourly', '48', ...keep, '--prune']);
}

/** The longest any copy is kept, in days. */
export const keptDays = (settings) => Math.max(settings.keepDaily, settings.keepWeekly * 7, settings.keepMonthly * 31);

/** The environment of an rclone remote called `sealed:` that encrypts names and contents on their way to `dest`. */
export async function sealedRemote(dest, password) {
  const obscured = (await run('rclone', ['obscure', password])).trim();
  return { RCLONE_CONFIG_SEALED_TYPE: 'crypt', RCLONE_CONFIG_SEALED_REMOTE: dest, RCLONE_CONFIG_SEALED_PASSWORD: obscured };
}

/** The names of a bucket's files, one a line. */
export const bucketFiles = (source) => run('rclone', ['lsf', '-R', '--files-only', source]);

/** The names of a folder's files, one a line, relative to the folder. */
export async function folderFiles(path) {
  const entries = await readdir(path, { recursive: true, withFileTypes: true });
  const names = entries.filter((entry) => !entry.isDirectory()).map((entry) => relative(path, join(entry.parentPath, entry.name)));
  return names.sort().map((name) => `${name}\n`).join('');
}

/** A time as a folder name that sorts in time order. */
export const folderStamp = (date) => date.toISOString().replace(/[:.]/g, '-');

/**
 * Mirrors a bucket. A file deleted or changed at the source leaves `current` for a folder named after the run, so
 * restoring `current` never brings a deleted file back, and earlier versions are there until they age out.
 */
export async function mirrorBucket(name, source, env, settings, now = new Date()) {
  return withTempDir(async (dir) => {
    const list = join(dir, 'files');
    const listed = await bucketFiles(source);
    await writeFile(list, listed);
    const current = `sealed:${name}/current`;
    await run('rclone', ['sync', source, current, '--backup-dir', `sealed:${name}/replaced/${folderStamp(now)}`], { env });
    const count = listed.split('\n').filter(Boolean).length;
    const { bytes } = JSON.parse(await run('rclone', ['size', '--json', source]));
    // The check of the copy: every file that was listed reads back, through the encryption, as the source has it
    if (count > 0) await run('rclone', ['cryptcheck', source, current, '--one-way', '--files-from-raw', list], { env });
    // With no setting ever read, nothing is aged out
    if (!settings) return { files: count, bytes };
    const cutoff = new Date(now.getTime() - keptDays(settings) * 86_400_000).toISOString().slice(0, 10);
    const old = await run('rclone', ['lsf', '--dirs-only', `sealed:${name}/replaced`], { env }).catch(() => '');
    for (const stamp of old.split('\n').map((line) => line.replace(/\/$/, ''))) {
      if (/^\d{4}-\d{2}-\d{2}T/.test(stamp) && stamp.slice(0, 10) < cutoff) await run('rclone', ['purge', `sealed:${name}/replaced/${stamp}`], { env });
    }
    return { files: count, bytes };
  });
}
