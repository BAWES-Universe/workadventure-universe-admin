/**
 * What the backup job reported, as the Server and Issues pages show it. The job's error text stays here: it is matched against the few
 * causes it names outright, and anything else says that no known cause was sent.
 */
import { listBackups, type BackupItem, type BackupSource } from '@/lib/backup-status';
import type { BackupCard, BackupItemView, BackupProblem, BackupProblemCode } from '@/lib/server-types';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** What is copied. The other kinds are steps of the run (the list of deletions, the check of the copies, removing old ones). */
const COPIED = ['postgres', 'redis', 'dir', 'bucket'];
const RETRY_WINDOW = 3 * HOUR;

const UNREACHABLE = /could not connect|connection refused|could not translate host|no such host|connection timed out|i\/o timeout|timeout expired|no route to host|ECONNREFUSED|ENOTFOUND|ETIMEDOUT/i;
/** The restore test starts after the copy is stored: its own programs, or anything about the throwaway server it restores into. */
const RESTORE = /restore test failed|\b(pg_restore|initdb|pg_ctl)\b|scratch-pg-/i;
/** The database's own tools, by name or full path. */
const DATABASE_TOOL = /^(\S*\/)?(psql|pg_dump|redis-cli)\b/;

/** The cause the error itself names, or null. */
function namedCause(error: string): BackupProblemCode | null {
  if (/no space left|disk full|quota exceeded/i.test(error)) return 'no_room';
  if (/wrong password|no key found/i.test(error)) return 'password';
  // Which program complained says which end did not answer: the database's own tools, or the one that keeps the copies
  if (UNREACHABLE.test(error)) {
    if (DATABASE_TOOL.test(error) || error.startsWith('psql stopped')) return 'database_unreachable';
    return error.startsWith('restic ') ? 'store_unreachable' : 'unreachable';
  }
  return null;
}

function causeOf(item: BackupItem): BackupProblemCode {
  // A step of the run says which step failed: the copies may all be there
  if (item.kind === 'deletions') return 'deletion_list';
  if (item.kind === 'prune') return 'old_copies';
  const error = item.error ?? '';
  const named = namedCause(error);
  if (item.kind === 'check') return named === 'password' || named === 'store_unreachable' ? named : 'copies_check';
  if (item.kind === 'run') return named === 'password' || named === 'store_unreachable' || named === 'no_room' ? named : 'stopped';
  if (item.kind === 'postgres' && RESTORE.test(error)) return 'restore_test';
  return named ?? 'not_copied';
}

/** A name from the job's own settings, and nothing that is not one. */
const nameOf = (value: string) => (/^[a-z0-9 _-]{1,60}$/i.test(value) ? value : 'item');
const named = (item: BackupItem) => ({ name: nameOf(item.name), database: item.kind === 'postgres' });

const viewOf = (item: BackupItem): BackupItemView => ({
  ...named(item),
  ok: item.ok,
  bytes: item.bytes ?? null,
  files: item.files ?? null,
  restored: item.ok && item.tablesRestored !== undefined,
  restoreFailed: !item.ok && causeOf(item) === 'restore_test',
});

/** The first thing that went wrong, a copy before a step of the run. */
function firstProblem(items: BackupItem[]): BackupProblem {
  const bad = items.filter((item) => !item.ok);
  const copy = bad.find((item) => COPIED.includes(item.kind));
  if (copy) return { code: causeOf(copy), item: named(copy) };
  return bad[0] ? { code: causeOf(bad[0]), item: null } : { code: 'not_copied', item: null };
}

export function backupCard(source: BackupSource, now: Date): BackupCard {
  const { full, deletions } = source;
  const fullFailed = !!full && !full.ok;
  // A later full run takes the lists again, so an older failed list no longer counts
  const listFailed = !!deletions && !deletions.ok && (!full || deletions.finishedAt > full.finishedAt);
  const since = (at: string | undefined, size: number) => (at ? Math.floor((now.getTime() - Date.parse(at)) / size) : undefined);
  let state: BackupCard['state'] = 'ok';
  let problem: BackupProblem | null = null;
  if (fullFailed || listFailed) {
    state = 'failed';
    // Whatever went wrong in an hourly run, it is the list that was not saved: the nightly copy is its own matter
    problem = fullFailed ? firstProblem(full.items) : { code: 'deletion_list', item: null };
  } else if (source.overdue) {
    state = 'late';
    problem = source.lastGoodFullAt ? { code: 'quiet', item: null, days: since(source.lastGoodFullAt, DAY) } : { code: 'never', item: null };
  } else if (source.deletionListOverdue && source.lastGoodDeletionsAt) {
    state = 'late';
    problem = { code: 'list_quiet', item: null, hours: since(source.lastGoodDeletionsAt, HOUR) };
  }
  const lastTry = [full?.finishedAt, deletions?.finishedAt].filter((at): at is string => !!at);
  const lastTryAt = (fullFailed ? full.finishedAt : lastTry.sort().at(-1)) ?? null;
  return {
    source: source.source,
    state,
    problem,
    lastTryAt,
    // The job tries a failed run again every hour, unless it has stopped saying anything
    retrying: state === 'failed' && !!lastTryAt && now.getTime() - Date.parse(lastTryAt) <= RETRY_WINDOW,
    lastGoodAt: source.lastGoodFullAt ?? null,
    items: (full?.items ?? []).filter((item) => COPIED.includes(item.kind)).map(viewOf),
  };
}

export async function backupCards(now: Date = new Date()): Promise<BackupCard[]> {
  // Orbit's own first, then by name
  return (await listBackups(now)).map((source) => backupCard(source, now)).sort((a, b) => Number(b.source === 'orbit') - Number(a.source === 'orbit') || a.source.localeCompare(b.source));
}
