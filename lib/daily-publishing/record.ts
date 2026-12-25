import type { Prisma } from '@prisma/client';
import { lineage } from '@/lib/daily-publishing/reconcile';

// A Library action names the team copy and the exact revision of it that the action committed (library_item_versions.number):
// the same source version can have more than one revision, and the calendar must open the one that was recorded.
type Target =
  | { destination: 'library'; teamId: string; teamCopyId: string; teamCopyVersion: number }
  | { destination: 'link' | 'discover'; teamId?: never; teamCopyId?: never; teamCopyVersion?: never };

export type PublishEvent = Target & {
  userId: string;
  requestId: string;
  artifactId: string;
  version: number;
  /** The identity the action stored with what it wrote (a team revision), so the two agree even if the page goes meanwhile. */
  workId?: string;
  trigger: 'person' | 'brick_request';
  action: 'publish' | 'restore' | 'relist' | 'share' | 'unpublish';
  // The existing version's publishedAt BEFORE the successful write, including pre-ledger history.
  previouslyPublished: boolean;
  /** From `wasShown`, read at the same moment: earlier work that had been seen and that this version may or may not be. */
  unsureOf?: string[];
  /** The version row, when the caller read it before work that takes a while (storing a team copy). */
  versionId?: string;
  succeededAt: Date;
  timeZone?: string;
};

export function validZone(zone: string): boolean {
  if (!zone.trim() || zone.startsWith('+') || zone.startsWith('-')) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export function localDay(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

type Db = Prisma.TransactionClient;

/** One piece of work, however many rows hold it: a restore and a copy of one's own page carry the id of the row it first appeared in. */
export async function workOf(db: Db, artifactId: string, version: number): Promise<string> {
  const row = await db.artifactVersion.findUnique({ where: { artifactId_number: { artifactId, number: version } }, select: { id: true, workId: true } });
  return row ? (row.workId ?? row.id) : `${artifactId}:${version}`;
}

/** The version rows that hold one of these identities, and what was seen of each. */
const versionsOf = (db: Db, works: string[]) =>
  db.artifactVersion.findMany({ where: { OR: [{ id: { in: works } }, { workId: { in: works } }] }, select: { id: true, workId: true, artifactId: true, number: true, publishedAt: true, shownBefore: true } });

/**
 * The team revisions that hold this work. One written while the upgrade was rolling out carries no identity, so it is still
 * found by the page and version it was copied from: the one asked about, or any other that holds the same work.
 */
const holding = (works: string[], from: { artifactId: string; number: number }[]): Prisma.LibraryItemVersionWhereInput[] => [
  { workId: { in: works } },
  ...from.map((one) => ({ workId: null, sourceVersion: one.number, item: { sourceArtifactId: one.artifactId } })),
];

/** The identity of each of these team revisions: its own, or that of the version it was copied from. */
async function identitiesOf(db: Db, revisions: { workId: string | null; sourceVersion: number | null; item: { sourceArtifactId: string | null } }[]): Promise<string[]> {
  const identities = await Promise.all(revisions.map(async (one) =>
    one.workId ?? (one.item.sourceArtifactId !== null && one.sourceVersion !== null ? workOf(db, one.item.sourceArtifactId, one.sourceVersion) : null)));
  return identities.filter((work): work is string => work !== null);
}

/**
 * What may have changed between `wasShown` and this write. `gone`: the page was deleted while its files were being stored, so
 * nothing about it can be checked any more and nothing is new. `seen`: the last look at another page that was deleted meanwhile
 * marked this version as shown (reconcile.ts). `unsureOf`: what is still there to compare with; a name that no row has any more
 * was either closed as this work, which marks it as above, or found to be other work before its page went.
 */
async function sinceAsked(db: Db, event: PublishEvent): Promise<{ gone: boolean; seen: boolean; unsureOf: string[] }> {
  // Held until this commits, so a delete of the page waits, and then moves this record onto the work (see `moveFromDeleted`)
  await db.$queryRaw`SELECT 1 FROM artifact_versions WHERE artifact_id = ${event.artifactId} AND number = ${event.version} FOR KEY SHARE`;
  const row = await db.artifactVersion.findUnique({ where: { artifactId_number: { artifactId: event.artifactId, number: event.version } }, select: { id: true, shownBefore: true } });
  const named = new Set(event.unsureOf?.length ? (await versionsOf(db, event.unsureOf)).flatMap((one) => [one.id, one.workId]) : []);
  return { gone: event.versionId !== undefined && row?.id !== event.versionId, seen: row?.shownBefore === true, unsureOf: (event.unsureOf ?? []).filter((work) => named.has(work)) };
}

const identified = { workId: true, sourceVersion: true, item: { select: { sourceArtifactId: true } } } as const;

/** The identities among these under which people could already see the work. */
async function seenAs(db: Db, userId: string, works: string[], also: { artifactId: string; number: number }[]): Promise<string[]> {
  if (!works.length) return [];
  const rows = await versionsOf(db, works);
  // The record and the Library revisions both outlive a deleted page
  const published = await db.dailyPublication.findMany({ where: { userId, workId: { in: works }, action: 'publish' }, select: { workId: true } });
  const given = await db.libraryItemVersion.findMany({ where: { addedById: userId, OR: holding(works, [...also, ...rows]) }, select: identified });
  return [...new Set([
    ...rows.filter((row) => Boolean(row.publishedAt) || row.shownBefore === true).map((row) => row.workId ?? row.id),
    ...published.map((row) => row.workId!),
    ...(await identitiesOf(db, given)),
  ])];
}

/**
 * Whether people could already see the work in this version: published, shown by a link that showed every change, or given to
 * a team Library. Read BEFORE the write that publishes. `unsureOf` is what was seen of work this version may be a repeat of,
 * while that cannot be told (see `lineage`).
 */
export async function wasShown(db: Db, userId: string, artifactId: string, version: number): Promise<{ shown: boolean; unsureOf: string[] }> {
  const { sure, all } = await lineage(db, userId, await workOf(db, artifactId, version));
  if ((await seenAs(db, userId, sure, [{ artifactId, number: version }])).length) return { shown: true, unsureOf: [] };
  return { shown: false, unsureOf: await seenAs(db, userId, all.filter((work) => !sure.includes(work)), []) };
}

/** The zone a Game sends with an action: one it cannot mean is dropped, never a reason to refuse the action. */
export const zoneOf = (zone: string | undefined): string | undefined => (zone !== undefined && validZone(zone) ? zone : undefined);

/**
 * Internal only. Call in the transaction of a successful authorized action, never from a browser,
 * a scheduled job or an asynchronous listing check. A Library addition or update is a publish.
 * The caller supplies a stable request id and the version of the maker's artifact (not its team copy).
 */
export async function recordPublish(tx: Prisma.TransactionClient, event: PublishEvent) {
  const { userId, requestId, artifactId, version, action, destination, succeededAt, trigger } = event;
  if (!requestId || !artifactId || !Number.isSafeInteger(version) || version <= 0 ||
      (trigger !== 'person' && trigger !== 'brick_request') ||
      (event.timeZone !== undefined && !validZone(event.timeZone)) ||
      (destination === 'library' && (!event.teamId || !event.teamCopyId || !Number.isSafeInteger(event.teamCopyVersion) || event.teamCopyVersion! <= 0))) {
    throw new Error('Invalid daily publication');
  }

  // Upsert acquires the same row lock even across different requests/destinations. Subsequent
  // reads see the winning commit at the normal PostgreSQL READ COMMITTED isolation level.
  const [account] = await tx.$queryRaw<{ timeZone: string }[]>`
    INSERT INTO daily_publishers(user_id,time_zone) VALUES (${userId},${event.timeZone ?? 'UTC'})
    ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id
    RETURNING time_zone AS "timeZone"`;
  const original = await tx.dailyPublication.findUnique({ where: { userId_requestId: { userId, requestId } } });
  if (original) {
    if (original.artifactId !== artifactId || original.version !== version || original.destination !== destination ||
        original.teamId !== (event.teamId ?? null) || original.teamCopyId !== (event.teamCopyId ?? null) ||
        original.teamCopyVersion !== (event.teamCopyVersion ?? null) ||
        original.action !== action || original.trigger !== trigger) {
      throw new Error('Publication request id already used');
    }
    return original;
  }
  // Learn the current zone on a direct publish as well as a visit to Yours.
  // Never let a delayed replay overwrite a newer preference.
  if (event.timeZone && event.timeZone !== account.timeZone) {
    await tx.dailyPublisher.update({ where: { userId }, data: { timeZone: event.timeZone } });
  }
  const timeZone = event.timeZone ?? account.timeZone;
  const localDate = localDay(succeededAt, timeZone);
  const teamId = event.teamId ?? null;
  const creditable = action === 'publish';
  // A restored or copied version of work that was already recorded is that work again
  const workId = event.workId ?? (await workOf(tx, artifactId, version));
  // Also what the version holds now: it may have been given its identity while the action was copying its files
  const { sure, all } = creditable ? await lineage(tx, userId, workId, await workOf(tx, artifactId, version)) : { sure: [], all: [] };
  const surely = new Set<string | null>(sure);
  const since = creditable ? await sinceAsked(tx, event) : { gone: false, seen: false, unsureOf: [] };
  const history = creditable ? await tx.dailyPublication.findMany({
    where: { userId, workId: { in: all }, action: 'publish' },
    select: { teamId: true, workId: true },
  }) : [];
  // Seen before for certain: no credit. Seen only if this turns out to repeat something: the credit waits (reconcile.ts)
  const personalNew = creditable && !since.gone && !since.seen && !event.previouslyPublished && !history.some(row => surely.has(row.workId));
  const personalWaits = personalNew ? [...new Set([...since.unsureOf, ...history.map(row => row.workId!)])] : [];
  const personal = personalNew && !personalWaits.length;
  let team = false;
  let teamWaits: string[] = [];
  if (creditable && !since.gone && teamId !== null && !history.some(row => row.teamId === teamId && surely.has(row.workId))) {
    // Given to this team before the record existed. The revision being recorded is already written, so it is left out
    const given = async (works: string[], also: { artifactId: string; number: number }[]) => !works.length ? [] : tx.libraryItemVersion.findMany({
      where: { addedById: userId, item: { universeId: teamId }, OR: holding(works, [...also, ...(await versionsOf(tx, works))]), NOT: { itemId: event.teamCopyId, number: event.teamCopyVersion } },
      select: identified,
    });
    if (!(await given(sure, [{ artifactId, number: version }])).length) {
      teamWaits = [...new Set([
        ...history.filter(row => row.teamId === teamId).map(row => row.workId!),
        ...(await identitiesOf(tx, await given(all.filter(work => !surely.has(work)), []))),
      ])];
      team = !teamWaits.length;
    }
  }
  const dayEarned = personal && !(await tx.dailyPublication.findFirst({
    where: { userId, localDate, dayEarned: true }, select: { userId: true },
  }));
  const teamDayEarned = team && !(await tx.dailyPublication.findFirst({
    where: { userId, localDate, teamId, teamDayEarned: true }, select: { userId: true },
  }));
  // A pin belongs to the selected version. It must not quietly return if a withdrawn
  // link later becomes public again. Team changes never change personal pins.
  if (destination !== 'library') {
    if (action === 'unpublish' || action === 'share') {
      await tx.dailyProfilePin.deleteMany({ where: { userId, artifactId } });
    } else if (action === 'publish') {
      await tx.dailyProfilePin.deleteMany({ where: { userId, artifactId, version: { not: version } } });
    }
  }
  return tx.dailyPublication.create({ data: {
    userId, requestId, artifactId, version, workId, trigger, action, destination, teamId, teamCopyId: event.teamCopyId ?? null, teamCopyVersion: event.teamCopyVersion ?? null,
    timeZone, localDate, succeededAt, personal, team, dayEarned, teamDayEarned, personalWaits, teamWaits,
  } });
}
