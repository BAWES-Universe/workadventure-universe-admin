import { isDeepStrictEqual } from 'node:util';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';

/**
 * Fills, for one person, what rows made before the work identity was kept (or by the release before, while the upgrade rolls
 * out) do not say. It runs before anything that asks whether work is new, and before a page is deleted, so there is no moment
 * between the upgrade and a backfill in which old work counts as new. Safe to run again at any point: it only fills blanks.
 */

interface Files {
  get(key: string): Promise<string>;
  /** What tells one file's bytes from another's without reading them; a copy keeps it. */
  etag(key: string): Promise<string>;
}

interface Candidate {
  id: string;
  artifactId: string;
  fileKey: string;
  sizeBytes: number;
  media: unknown;
  sourceId: string;
  sourceWorkId: string | null;
  sourceArtifactId: string;
  sourceFileKey: string;
  sourceSizeBytes: number;
  sourceMedia: unknown;
}

type Carried = { name?: string; contentType?: string; sizeBytes?: number; key?: string };
const listed = (media: unknown): Carried[] => (Array.isArray(media) ? (media as Carried[]) : []);

/** The files a version carries, as what they are rather than where they are kept: a copy keeps them at new addresses. */
const carried = (media: unknown): unknown[] =>
  listed(media)
    .map(({ name, contentType, sizeBytes }) => [name, contentType, sizeBytes])
    .sort();

/** Whether two versions could be the same from what their rows say, before any file is looked at. */
const alike = (row: Candidate) => row.sizeBytes === row.sourceSizeBytes && isDeepStrictEqual(carried(row.media), carried(row.sourceMedia));

/** How many versions are compared at a time: their files are read together, and let go of before the next. */
const AT_A_TIME = 8;

/**
 * While a version was blank, a restore, a copy, a team copy or the record may have named it as the work itself, also from a
 * request running at the same moment as the one that gave it its identity. Those are the earlier work too, and are moved
 * onto it. Only a row written that way names a version whose work is another one, so this changes nothing else.
 */
async function follow(db: Prisma.TransactionClient, userId: string): Promise<void> {
  await db.$executeRaw`
    UPDATE artifact_versions v SET work_id = s.work_id
    FROM artifacts a, artifact_versions s
    WHERE a.id = v.artifact_id AND a.owner_id = ${userId} AND s.id = v.work_id AND s.work_id <> s.id`;
  await db.$executeRaw`
    UPDATE library_item_versions l SET work_id = s.work_id
    FROM artifact_versions s WHERE l.added_by_id = ${userId} AND s.id = l.work_id AND s.work_id <> s.id`;
  await db.$executeRaw`
    UPDATE daily_publications p SET work_id = s.work_id
    FROM artifact_versions s WHERE p.user_id = ${userId} AND s.id = p.work_id AND s.work_id <> s.id`;
  // What a credit waits on is named by the work too: the row that ties an old name to it may be deleted later
  await db.$executeRaw`
    UPDATE daily_publications p SET
      personal_waits = ARRAY(SELECT COALESCE(s.work_id, w.id) FROM unnest(p.personal_waits) AS w(id) LEFT JOIN artifact_versions s ON s.id = w.id),
      team_waits = ARRAY(SELECT COALESCE(s.work_id, w.id) FROM unnest(p.team_waits) AS w(id) LEFT JOIN artifact_versions s ON s.id = w.id)
    WHERE p.user_id = ${userId} AND (cardinality(p.personal_waits) > 0 OR cardinality(p.team_waits) > 0)`;
}

/**
 * The blank versions of one person that read as a restore or a copy of an earlier one of theirs. "Restored version 2" or "Copy
 * of version 2" is free text, so it only says where to look.
 */
function candidatesOf(db: Prisma.TransactionClient, userId: string): Promise<Candidate[]> {
  return db.$queryRaw<Candidate[]>`
    SELECT v.id, v.artifact_id AS "artifactId", v.file_key AS "fileKey", v.size_bytes AS "sizeBytes", v.media, s.id AS "sourceId",
           s.work_id AS "sourceWorkId", s.artifact_id AS "sourceArtifactId", s.file_key AS "sourceFileKey", s.size_bytes AS "sourceSizeBytes",
           s.media AS "sourceMedia"
    FROM artifacts a
    JOIN artifact_versions v ON v.artifact_id = a.id AND v.work_id IS NULL
    JOIN artifact_versions s ON s.artifact_id = a.id AND s.number < v.number
      AND s.number = substring(v.summary from '^Restored version ([1-9][0-9]{0,8})$')::int
    WHERE a.owner_id = ${userId}
    UNION ALL
    SELECT v.id, v.artifact_id, v.file_key, v.size_bytes, v.media, s.id, s.work_id, s.artifact_id, s.file_key, s.size_bytes, s.media
    FROM artifacts a
    JOIN artifacts o ON o.id = a.copied_from_id AND o.owner_id = a.owner_id
    JOIN artifact_versions v ON v.artifact_id = a.id AND v.number = 1 AND v.work_id IS NULL
    JOIN artifact_versions s ON s.artifact_id = o.id
      AND s.number = substring(v.summary from '^Copy of version ([1-9][0-9]{0,8})$')::int
    WHERE a.owner_id = ${userId}`;
}

/** Adds every identity that what is written ties to these: a version row's own id and the work it says it is. */
async function written(db: Prisma.TransactionClient, works: Set<string>): Promise<void> {
  for (let size = 0; size < works.size; ) {
    size = works.size;
    const ids = [...works];
    const rows = await db.artifactVersion.findMany({ where: { OR: [{ id: { in: ids } }, { workId: { in: ids } }] }, select: { id: true, workId: true } });
    for (const row of rows) if (row.workId) works.add(row.id).add(row.workId);
  }
}

/**
 * The identities a piece of work may be kept under. `sure` are the ones that are it. `all` adds those it may be: while a restore
 * or a copy could not be compared (a file could not be read, or the database failed on the way), it is looked up together with
 * what it reads as a repeat of, both ways, so that neither earns again before that can be told.
 */
export async function lineage(db: Prisma.TransactionClient, userId: string, ...starts: string[]): Promise<{ sure: string[]; all: string[] }> {
  const sure = new Set(starts);
  await written(db, sure);
  const links = (await candidatesOf(db, userId)).filter(alike).map((row) => [row.id, row.sourceWorkId ?? row.sourceId]);
  const all = new Set(sure);
  for (let size = 0; size < all.size; ) {
    size = all.size;
    for (const [later, earlier] of links) if (all.has(later) || all.has(earlier)) all.add(later).add(earlier);
    await written(db, all);
  }
  return { sure: [...sure], all: [...all] };
}

/** Whether the files two versions carry under each name hold the same bytes; null when that cannot be told now. */
async function sameCarried(row: Candidate, files: Files): Promise<boolean | null> {
  const from = new Map(listed(row.sourceMedia).map((file) => [file.name, file.key]));
  const moved = listed(row.media).filter((file) => from.get(file.name) !== file.key);
  for (let start = 0; start < moved.length; start += AT_A_TIME) {
    const compared = await Promise.all(
      moved.slice(start, start + AT_A_TIME).map(async (file) => {
        try {
          const [own, source] = await Promise.all([files.etag(file.key!), files.etag(from.get(file.name)!)]);
          return own === source;
        } catch {
          return null;
        }
      }),
    );
    if (compared.includes(false)) return false;
    if (compared.includes(null)) return null;
  }
  return true;
}

/**
 * A summary that reads "Restored version 2" or "Copy of version 2" is free text, so it only says where to look: the version is
 * that work again when its file and what it carries are the same. Otherwise it is work of its own, and is marked so. Answers
 * with the versions that could not be told apart yet, which stay blank and are looked at again the next time.
 */
async function settleRestoresAndCopies(userId: string, files: Files): Promise<Candidate[]> {
  const candidates = await candidatesOf(prisma, userId);
  if (!candidates.length) return [];
  // Oldest first, so what a restore was restored from is settled before it
  const order = await prisma.artifactVersion.findMany({ where: { id: { in: candidates.map((row) => row.id) } }, select: { id: true }, orderBy: [{ createdAt: 'asc' }, { number: 'asc' }] });
  const byId = new Map(candidates.map((row) => [row.id, row]));
  const rows = order.map(({ id }) => byId.get(id)!);
  const unsettled = new Map<string, Candidate>();
  for (let start = 0; start < rows.length; start += AT_A_TIME) {
    const batch = rows.slice(start, start + AT_A_TIME);
    const read = new Map<string, Promise<string | null>>();
    for (const key of batch.filter(alike).flatMap((row) => [row.fileKey, row.sourceFileKey])) {
      if (!read.has(key)) read.set(key, files.get(key).catch(() => null));
    }
    for (const row of batch) {
      let same = alike(row);
      // What it may be a repeat of is not settled: its identity is not known either
      if (same && unsettled.has(row.sourceId)) {
        unsettled.set(row.id, row);
        continue;
      }
      if (same) {
        const [own, from] = await Promise.all([read.get(row.fileKey)!, read.get(row.sourceFileKey)!]);
        if (own === null || from === null) {
          unsettled.set(row.id, row);
          continue;
        }
        same = own === from;
      }
      if (same) {
        const media = await sameCarried(row, files);
        if (media === null) {
          unsettled.set(row.id, row);
          continue;
        }
        same = media;
      }
      const source = same ? await prisma.artifactVersion.findUnique({ where: { id: row.sourceId }, select: { workId: true } }) : null;
      await prisma.artifactVersion.updateMany({ where: { id: row.id, workId: null }, data: { workId: same ? (source?.workId ?? row.sourceId) : row.id } });
    }
  }
  return [...unsettled.values()];
}

/**
 * What people can already see, or could, stays seen on every row holding the same work, so deleting one page does not make a
 * copy new.
 */
async function keepSeen(db: Prisma.TransactionClient, userId: string): Promise<void> {
  await db.$executeRaw`
    UPDATE artifact_versions v SET shown_before = true
    FROM artifacts a
    WHERE a.id = v.artifact_id AND a.owner_id = ${userId} AND NOT v.shown_before AND COALESCE(v.work_id, v.id) IN (
      SELECT COALESCE(s.work_id, s.id)
      FROM artifact_versions s JOIN artifacts b ON b.id = s.artifact_id
      WHERE b.owner_id = ${userId} AND (s.shown_before OR s.published_at IS NOT NULL
        OR (b.open_scope = 'link' AND b.follows_latest AND b.published_version IS NULL))
      UNION
      SELECT work_id FROM library_item_versions WHERE added_by_id = ${userId} AND work_id IS NOT NULL)`;
}

/** A team Library revision names the page and version it was taken from. Rows that are still blank are left for later. */
async function nameRevisions(db: Prisma.TransactionClient, userId: string, blank: string[]): Promise<void> {
  await db.$executeRaw`
    UPDATE library_item_versions l SET work_id = COALESCE(s.work_id, s.id)
    FROM library_items i, artifact_versions s, artifacts a
    WHERE l.work_id IS NULL AND i.id = l.item_id AND s.artifact_id = i.source_artifact_id AND s.number = l.source_version
      AND a.id = s.artifact_id AND (a.owner_id = ${userId} OR l.added_by_id = ${userId})
      AND NOT (s.id = ANY(${blank}::text[]))`;
}

/**
 * Gives the credit a publication was left waiting for, or settles that there is none, once it can be told whether the work had
 * been seen before. Each is looked at under the lock recordPublish takes and answered once: an answered one waits for nothing.
 */
async function settleCredit(userId: string): Promise<void> {
  const waiting = await prisma.dailyPublication.findMany({
    where: { userId, OR: [{ personalWaits: { isEmpty: false } }, { teamWaits: { isEmpty: false } }] },
    orderBy: [{ succeededAt: 'asc' }, { requestId: 'asc' }],
    select: { requestId: true },
  });
  for (const { requestId } of waiting) {
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM daily_publishers WHERE user_id = ${userId} FOR UPDATE`;
      const row = await tx.dailyPublication.findUnique({ where: { userId_requestId: { userId, requestId } } });
      if (!row?.workId) return;
      const own = await lineage(tx, userId, row.workId);
      // true: it was new work. false: it had been seen. null: nothing was waiting, or it still cannot be told
      const answer = async (waits: string[]): Promise<boolean | null> => {
        if (!waits.length) return null;
        const theirs = (await lineage(tx, userId, ...waits)).sure;
        const among = (works: string[]) => theirs.some((work) => works.includes(work));
        if (among(own.sure)) return false;
        return among(own.all) ? null : true;
      };
      let personal = await answer(row.personalWaits);
      let team = await answer(row.teamWaits);
      // A page deleted while this was being read leaves names that no row has: the next look reads them as moved. Asked last,
      // so that it covers everything read above
      const named = async (waits: string[]) => {
        const names = [row.workId!, ...waits];
        const rows = await tx.artifactVersion.findMany({ where: { OR: [{ id: { in: names } }, { workId: { in: names } }] }, select: { id: true, workId: true } });
        const has = new Set(rows.flatMap((one) => [one.id, one.workId]));
        return names.every((name) => has.has(name));
      };
      if (personal && !(await named(row.personalWaits))) personal = null;
      if (team && !(await named(row.teamWaits))) team = null;
      if (personal === null && team === null) return;
      // A day is given once, also when it is given late
      const free = async (where: Prisma.DailyPublicationWhereInput) =>
        !(await tx.dailyPublication.findFirst({ where: { userId, localDate: row.localDate, ...where }, select: { userId: true } }));
      await tx.dailyPublication.update({
        where: { userId_requestId: { userId, requestId } },
        data: {
          ...(personal === null ? {} : { personalWaits: [] }),
          ...(personal ? { personal: true, dayEarned: await free({ dayEarned: true }) } : {}),
          ...(team === null ? {} : { teamWaits: [] }),
          ...(team ? { team: true, teamDayEarned: await free({ teamId: row.teamId, teamDayEarned: true }) } : {}),
        },
      });
    });
  }
}

/**
 * The last look at a page that is going. A restore or a copy that could not be compared, where one of the two is on this page,
 * never can be once it has gone: it is recorded as the work it reads as a repeat of, so whatever was seen of either counts for
 * both, a team's Library included. A transaction of its own, just before the delete: it takes only the rows it writes, and not
 * the publisher's lock, so it cannot lock against publishing, sharing or another delete.
 */
async function closeComparisons(tx: Prisma.TransactionClient, userId: string, leaving: string): Promise<void> {
  const rows = (await candidatesOf(tx, userId)).filter(alike);
  const blank = new Map(rows.map((row) => [row.id, row]));
  // How far up its chain of blank versions each one is. A restore of a restore of a copy: each step names an earlier version,
  // so this ends
  const steps = (row: Candidate) => {
    let count = 0;
    for (let at: Candidate | undefined = row; at; at = blank.get(at.sourceId)) count += 1;
    return count;
  };
  const closing = rows.filter((row) => row.artifactId === leaving || row.sourceArtifactId === leaving).sort((a, b) => steps(a) - steps(b));
  if (!closing.length) return;
  // What it came from first, so that the whole chain lands on one identity
  for (const row of closing) {
    await tx.$executeRaw`
      UPDATE artifact_versions v SET work_id = COALESCE(s.work_id, s.id)
      FROM artifact_versions s WHERE v.id = ${row.id} AND v.work_id IS NULL AND s.id = ${row.sourceId}`;
  }
  await follow(tx, userId);
  await nameRevisions(tx, userId, rows.filter((row) => !closing.includes(row)).map((row) => row.id));
  await keepSeen(tx, userId);
}

/**
 * Inside the delete, after its rows are gone: a publication or a team revision written while the last look ran may still name
 * one of them, and is moved to the work that row was.
 */
export async function moveFromDeleted(tx: Prisma.TransactionClient, userId: string, versions: { id: string; workId: string | null }[]): Promise<void> {
  const moved = versions.filter((row) => row.workId !== null && row.workId !== row.id);
  if (!moved.length) return;
  const from = moved.map((row) => row.id);
  const to = moved.map((row) => row.workId!);
  await tx.$executeRaw`
    UPDATE daily_publications p SET work_id = m.to_id
    FROM unnest(${from}::text[], ${to}::text[]) AS m(from_id, to_id) WHERE p.user_id = ${userId} AND p.work_id = m.from_id`;
  await tx.$executeRaw`
    UPDATE library_item_versions l SET work_id = m.to_id
    FROM unnest(${from}::text[], ${to}::text[]) AS m(from_id, to_id) WHERE l.added_by_id = ${userId} AND l.work_id = m.from_id`;
}

/**
 * A publish, restore or copy is never refused because this bookkeeping could not be done. `leaving` names a page that is about
 * to be deleted: if a database step fails then, this throws, so the page stays and the delete can be asked for again.
 */
export async function reconcileWork(userId: string, files: Files, leaving?: string): Promise<void> {
  try {
    const unsettled = await settleRestoresAndCopies(userId, files);
    await follow(prisma, userId);
    await nameRevisions(prisma, userId, unsettled.map((row) => row.id));
    await keepSeen(prisma, userId);
    await settleCredit(userId);
    if (leaving !== undefined) await prisma.$transaction((tx) => closeComparisons(tx, userId, leaving));
  } catch (error) {
    console.error('[DailyPublishing] Could not look at earlier versions:', error instanceof Prisma.PrismaClientKnownRequestError ? error.code : error instanceof Error ? error.name : 'unknown');
    if (leaving !== undefined) throw error;
  }
}
