/**
 * What the backup job reported, as the Server and Issues pages show it. The job's error text stays here: it is matched against the few
 * causes it names outright, and anything else says that no known cause was sent.
 */
import { getBackupSettings, listBackups, type BackupItem, type BackupRun, type BackupSource } from '@/lib/backup-status';
import type { BackupCard, BackupItemView, BackupProblem, BackupProblemCode, HeldThing } from '@/lib/server-types';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** What is copied. The other kinds are steps of the run (the list of deletions, the check of the copies, removing old ones). */
const COPIED = ['postgres', 'redis', 'dir', 'bucket'];
/** The job sends its lists every hour, so this long without a word means it is not trying. */
const HEARD = 3 * HOUR;

/** The job's own fixed words for a cause (backup/errors.mjs). Anything else says that no known cause was sent. */
const NAMED: [RegExp, BackupProblemCode][] = [
  [/no space left/i, 'no_room'],
  [/copies that were here cannot be opened/i, 'cannot_open'],
  [/wrong password/i, 'password'],
  [/sign-in refused/i, 'sign_in'],
  [/permission denied/i, 'no_permission'],
  [/stepped aside/i, 'stepped_aside'],
  [/server version mismatch/i, 'version'],
  [/locked by another run/i, 'busy'],
  [/on the system's own disk/i, 'no_work_disk'],
  [/timed out|lock timeout/i, 'timed_out'],
];
/** The restore test starts after the copy is stored. */
const RESTORE = /restore test failed/i;
/** The database's own tools. */
const DATABASE_TOOL = /^(psql|pg_dump|redis-cli)\b/;

/** The cause the error itself names, or null. */
function namedCause(error: string): BackupProblemCode | null {
  const found = NAMED.find(([pattern]) => pattern.test(error))?.[1];
  if (found) return found;
  // Which program complained says which end did not answer: the database's own tools, or the one that keeps the copies
  if (/could not connect/i.test(error)) {
    if (DATABASE_TOOL.test(error)) return 'database_unreachable';
    return error.startsWith('restic ') ? 'store_unreachable' : 'unreachable';
  }
  return null;
}

/** Causes that are about the copies or the place that keeps them, whichever step met them. */
const OF_THE_STORE: BackupProblemCode[] = ['password', 'sign_in', 'no_permission', 'store_unreachable', 'cannot_open', 'busy'];

function causeOf(item: BackupItem): BackupProblemCode {
  if (item.held) return 'held';
  // A step of the run says which step failed: the copies may all be there
  if (item.kind === 'deletions') return 'deletion_list';
  if (item.kind === 'prune') return 'old_copies';
  const error = item.error ?? '';
  if (item.kind === 'postgres' && RESTORE.test(error)) return 'restore_test';
  const named = namedCause(error);
  if (item.kind === 'check') return named && OF_THE_STORE.includes(named) ? named : 'copies_check';
  if (item.kind === 'run') return named && (OF_THE_STORE.includes(named) || named === 'no_room' || named === 'no_work_disk') ? named : 'stopped';
  return named ?? 'not_copied';
}

const UNIT: Record<string, 'rows' | 'files' | 'keys'> = { postgres: 'rows', redis: 'keys', dir: 'files', bucket: 'files' };

/** The two counts of a held copy: numbers only, read out of the job's fixed sentence. */
function heldCounts(item: BackupItem): Pick<BackupProblem, 'before' | 'now' | 'unit'> {
  const counts = /(\d+) then, (\d+) now/.exec(item.error ?? '');
  // A held list is about the source it lists
  const unit = UNIT[item.of ?? item.kind];
  return counts && unit ? { before: Number(counts[1]), now: Number(counts[2]), unit } : {};
}

/** A name from the job's own settings, and nothing that is not one. */
const nameOf = (value: string) => (/^[a-z0-9 _-]{1,60}$/i.test(value) ? value : 'item');
const named = (item: BackupItem) => ({ name: nameOf(item.name), database: (item.of ?? item.kind) === 'postgres' });

const viewOf = (item: BackupItem): BackupItemView => ({
  ...named(item),
  ok: item.ok,
  bytes: item.bytes ?? null,
  files: item.files ?? null,
  restored: item.ok && item.tablesRestored !== undefined,
  restoreFailed: !item.ok && causeOf(item) === 'restore_test',
  held: !item.ok && !!item.held,
});

/** The first thing that went wrong: what failed before what is only held, and a copy before a step of the run. */
function firstProblem(items: BackupItem[]): BackupProblem {
  const failed = items.filter((item) => !item.ok && !item.held);
  const bad = failed.length ? failed : items.filter((item) => !item.ok);
  const item = bad.find((one) => COPIED.includes(one.kind)) ?? bad[0];
  if (!item) return { code: 'not_copied', item: null };
  const code = causeOf(item);
  const about = COPIED.includes(item.kind) || code === 'held' ? named(item) : null;
  return { code, item: about, ...(code === 'held' ? heldCounts(item) : {}) };
}

/**
 * Everything held by the latest runs (the older first), once for each source. A copy says more than its list, unless a later list found
 * even less: accepting covers that too, so that is the number to show.
 */
function heldIn(runs: BackupRun[]): { things: HeldThing[]; takenAt: string | null } {
  const found = new Map<string, { thing: HeldThing; run: BackupRun }>();
  let takenAt: string | null = null;
  for (const run of runs) {
    for (const item of run.items.filter((one) => !one.ok && one.held)) {
      const key = `${item.of ?? item.kind}:${item.name}`;
      const thing = { ...named(item), ...heldCounts(item) };
      const seen = found.get(key);
      const lower = !!seen && seen.run !== run && thing.now !== undefined && seen.thing.now !== undefined && thing.now < seen.thing.now;
      if (!seen || lower || COPIED.includes(item.kind)) found.set(key, { thing, run });
      // The copy's own time, which a retry carries on unchanged; a report that names none is as old as its run
      const at = item.at ?? run.finishedAt;
      if (!takenAt || Date.parse(at) > Date.parse(takenAt)) takenAt = at;
    }
  }
  return { things: [...found.values()].map((one) => one.thing), takenAt };
}

export function backupCard(source: BackupSource, now: Date, acceptedAt?: string): BackupCard {
  const { full, deletions } = source;
  const fullFailed = !!full && !full.ok;
  // A later full run takes the lists again, so an older failed list no longer counts
  const listFailed = !!deletions && !deletions.ok && (!full || deletions.finishedAt > full.finishedAt);
  const since = (at: string | undefined, size: number) => (at ? Math.floor((now.getTime() - Date.parse(at)) / size) : undefined);
  let state: BackupCard['state'] = 'ok';
  let problem: BackupProblem | null = null;
  if (fullFailed || listFailed) {
    // A later list that failed counts beside the nightly run: a hold must not hide it
    const bad = [...(fullFailed ? full.items : []), ...(listFailed ? deletions!.items : [])].filter((item) => !item.ok);
    state = bad.length > 0 && bad.every((item) => item.held) ? 'held' : 'failed';
    const nightly = fullFailed ? full.items.filter((item) => !item.ok) : [];
    const listBroke = listFailed && deletions!.items.some((item) => !item.ok && !item.held);
    // Whatever failed in an hourly run, it is the list that was not saved: the nightly copy is its own matter
    if (state === 'held') problem = firstProblem(bad);
    else if (nightly.some((item) => !item.held) || (nightly.length > 0 && !listBroke)) problem = firstProblem(nightly);
    else problem = { code: 'deletion_list', item: null };
  } else if (source.overdue) {
    state = 'late';
    problem = source.lastGoodFullAt ? { code: 'quiet', item: null, days: since(source.lastGoodFullAt, DAY) } : { code: 'never', item: null };
  } else if (source.deletionListOverdue && source.lastGoodDeletionsAt) {
    state = 'late';
    problem = { code: 'list_quiet', item: null, hours: since(source.lastGoodDeletionsAt, HOUR) };
  }
  // An hourly run older than the last full one says nothing that run did not
  const held = heldIn([full, deletions && (!full || deletions.finishedAt > full.finishedAt) ? deletions : undefined].filter((run): run is BackupRun => !!run));
  const lastTry = [full?.finishedAt, deletions?.finishedAt].filter((at): at is string => !!at);
  const heard = lastTry.some((at) => now.getTime() - Date.parse(at) <= HEARD);
  const accepted = state === 'held' && !!held.takenAt && !!acceptedAt && Date.parse(acceptedAt) >= Date.parse(held.takenAt);
  // An accepted hold needs nothing more only while the job is there to clear it
  if (accepted && !heard) {
    state = 'late';
    problem = { code: 'silent', item: null };
  }
  const lastTryAt = (fullFailed ? full.finishedAt : lastTry.sort().at(-1)) ?? null;
  return {
    source: source.source,
    state,
    problem,
    lastTryAt,
    // The job tries what failed again after a growing wait, unless it has stopped saying anything
    retrying: state === 'failed' && heard,
    lastGoodAt: source.lastGoodFullAt ?? null,
    items: (full?.items ?? []).filter((item) => COPIED.includes(item.kind)).map(viewOf),
    held: held.things,
    accepted: accepted && heard,
    heldAt: held.takenAt,
  };
}

export async function backupCards(now: Date = new Date()): Promise<BackupCard[]> {
  // Orbit's own first, then by name
  const [sources, { dropsAcceptedAt }] = await Promise.all([listBackups(now), getBackupSettings()]);
  return sources.map((source) => backupCard(source, now, dropsAcceptedAt)).sort((a, b) => Number(b.source === 'orbit') - Number(a.source === 'orbit') || a.source.localeCompare(b.source));
}
