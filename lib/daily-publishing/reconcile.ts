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
}

interface Candidate {
  id: string;
  artifactId: string;
  fileKey: string;
  sizeBytes: number;
  media: unknown;
  sourceId: string;
  sourceArtifactId: string;
  sourceFileKey: string;
  sourceSizeBytes: number;
  sourceMedia: unknown;
}

/** The files a version carries, as what they are rather than where they are kept: a copy keeps them at new addresses. */
const carried = (media: unknown): unknown[] =>
  (Array.isArray(media) ? (media as { name?: string; contentType?: string; sizeBytes?: number }[]) : [])
    .map(({ name, contentType, sizeBytes }) => [name, contentType, sizeBytes])
    .sort();

/** How many versions are compared at a time: their files are read together, and let go of before the next. */
const AT_A_TIME = 8;

/**
 * While a version was blank, a restore, a copy, a team copy or the record may have named it as the work itself, also from a
 * request running at the same moment as the one that gave it its identity. Those are the earlier work too, and are moved
 * onto it. Only a row written that way names a version whose work is another one, so this changes nothing else.
 */
async function follow(userId: string): Promise<void> {
  await prisma.$executeRaw`
    UPDATE artifact_versions v SET work_id = s.work_id
    FROM artifacts a, artifact_versions s
    WHERE a.id = v.artifact_id AND a.owner_id = ${userId} AND s.id = v.work_id AND s.work_id <> s.id`;
  await prisma.$executeRaw`
    UPDATE library_item_versions l SET work_id = s.work_id
    FROM artifact_versions s WHERE l.added_by_id = ${userId} AND s.id = l.work_id AND s.work_id <> s.id`;
  await prisma.$executeRaw`
    UPDATE daily_publications p SET work_id = s.work_id
    FROM artifact_versions s WHERE p.user_id = ${userId} AND s.id = p.work_id AND s.work_id <> s.id`;
}

/**
 * A summary that reads "Restored version 2" or "Copy of version 2" is free text, so it only says where to look: the version is
 * that work again when its file and what it carries are the same. Otherwise it is work of its own, and is marked so. Answers
 * with the versions that could not be told apart yet, which stay blank and are looked at again the next time.
 */
async function settleRestoresAndCopies(userId: string, files: Files): Promise<Candidate[]> {
  const candidates = await prisma.$queryRaw<Candidate[]>`
    SELECT v.id, v.artifact_id AS "artifactId", v.file_key AS "fileKey", v.size_bytes AS "sizeBytes", v.media, s.id AS "sourceId",
           s.artifact_id AS "sourceArtifactId", s.file_key AS "sourceFileKey", s.size_bytes AS "sourceSizeBytes", s.media AS "sourceMedia"
    FROM artifacts a
    JOIN artifact_versions v ON v.artifact_id = a.id AND v.work_id IS NULL
    JOIN artifact_versions s ON s.artifact_id = a.id AND s.number < v.number
      AND s.number = substring(v.summary from '^Restored version ([1-9][0-9]{0,8})$')::int
    WHERE a.owner_id = ${userId}
    UNION ALL
    SELECT v.id, v.artifact_id, v.file_key, v.size_bytes, v.media, s.id, s.artifact_id, s.file_key, s.size_bytes, s.media
    FROM artifacts a
    JOIN artifacts o ON o.id = a.copied_from_id AND o.owner_id = a.owner_id
    JOIN artifact_versions v ON v.artifact_id = a.id AND v.number = 1 AND v.work_id IS NULL
    JOIN artifact_versions s ON s.artifact_id = o.id
      AND s.number = substring(v.summary from '^Copy of version ([1-9][0-9]{0,8})$')::int
    WHERE a.owner_id = ${userId}`;
  if (!candidates.length) return [];
  // Oldest first, so what a restore was restored from is settled before it
  const order = await prisma.artifactVersion.findMany({ where: { id: { in: candidates.map((row) => row.id) } }, select: { id: true }, orderBy: [{ createdAt: 'asc' }, { number: 'asc' }] });
  const byId = new Map(candidates.map((row) => [row.id, row]));
  const rows = order.map(({ id }) => byId.get(id)!);
  const unsettled = new Map<string, Candidate>();
  const alike = (row: Candidate) => row.sizeBytes === row.sourceSizeBytes && isDeepStrictEqual(carried(row.media), carried(row.sourceMedia));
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
async function keepSeen(userId: string): Promise<void> {
  await prisma.$executeRaw`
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

/**
 * Never throws: nothing a person asked for is refused because this bookkeeping could not be done. `leaving` names a page that
 * is about to be deleted: what could not be compared with it now never can be.
 */
export async function reconcileWork(userId: string, files: Files, leaving?: string): Promise<void> {
  try {
    const unsettled = await settleRestoresAndCopies(userId, files);
    await follow(userId);
    const blank = unsettled.map((row) => row.id);
    // A team Library revision names the page and version it was taken from
    await prisma.$executeRaw`
      UPDATE library_item_versions l SET work_id = COALESCE(s.work_id, s.id)
      FROM library_items i, artifact_versions s, artifacts a
      WHERE l.work_id IS NULL AND i.id = l.item_id AND s.artifact_id = i.source_artifact_id AND s.number = l.source_version
        AND a.id = s.artifact_id AND (a.owner_id = ${userId} OR l.added_by_id = ${userId})
        AND NOT (s.id = ANY(${blank}::text[]))`;
    await keepSeen(userId);
    // The last look at a page that is going: along a chain that could not be read and passes through it, what was seen at one
    // end counts as seen at the other
    const blankById = new Map(unsettled.map((row) => [row.id, row]));
    const last: { own: string; source: string }[] = [];
    for (const row of unsettled) {
      const back: string[] = [];
      let through = row.artifactId === leaving;
      // A restore of a restore of a copy: each step names an earlier version, so this ends
      for (let at: Candidate | undefined = row; at; at = blankById.get(at.sourceId)) {
        back.push(at.sourceId);
        through ||= at.sourceArtifactId === leaving;
      }
      if (through) last.push(...back.map((source) => ({ own: row.id, source })));
    }
    if (last.length) {
      const own = last.map((pair) => pair.own);
      const source = last.map((pair) => pair.source);
      // The later version was seen: so was what it came from
      await prisma.$executeRaw`
        UPDATE artifact_versions s SET shown_before = true
        FROM unnest(${own}::text[], ${source}::text[]) AS pair(own_id, source_id), artifact_versions v, artifacts a
        WHERE s.id = pair.source_id AND v.id = pair.own_id AND a.id = v.artifact_id AND (v.shown_before OR v.published_at IS NOT NULL
          OR (a.open_scope = 'link' AND a.follows_latest AND a.published_version IS NULL))`;
      // What it came from was seen: so is the later version, and what has named it as its work since
      await prisma.$executeRaw`
        UPDATE artifact_versions v SET shown_before = true
        FROM unnest(${own}::text[], ${source}::text[]) AS pair(own_id, source_id), artifact_versions s, artifacts b
        WHERE (v.id = pair.own_id OR v.work_id = pair.own_id) AND s.id = pair.source_id AND b.id = s.artifact_id
          AND (s.shown_before OR s.published_at IS NOT NULL
            OR (b.open_scope = 'link' AND b.follows_latest AND b.published_version IS NULL))`;
      // A mark just put on the page that is going is carried to every other row holding that work before it goes
      await keepSeen(userId);
    }
  } catch (error) {
    console.error('[DailyPublishing] Could not look at earlier versions:', error instanceof Prisma.PrismaClientKnownRequestError ? error.code : error instanceof Error ? error.name : 'unknown');
  }
}
