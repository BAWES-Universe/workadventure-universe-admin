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
  fileKey: string;
  sizeBytes: number;
  media: unknown;
  sourceId: string;
  sourceFileKey: string;
  sourceSizeBytes: number;
  sourceMedia: unknown;
}

/** The files a version carries, as what they are rather than where they are kept: a copy keeps them at new addresses. */
const carried = (media: unknown): unknown[] =>
  (Array.isArray(media) ? (media as { name?: string; contentType?: string; sizeBytes?: number }[]) : [])
    .map(({ name, contentType, sizeBytes }) => [name, contentType, sizeBytes])
    .sort();

/**
 * A summary that reads "Restored version 2" or "Copy of version 2" is free text, so it only says where to look: the version is
 * that work again when its file and what it carries are the same. Otherwise it is work of its own, and is marked so.
 */
async function settleRestoresAndCopies(userId: string, files: Files): Promise<boolean> {
  // Oldest first, so what a restore was restored from is settled before it
  const candidates = await prisma.$queryRaw<Candidate[]>`
    SELECT v.id, v.file_key AS "fileKey", v.size_bytes AS "sizeBytes", v.media,
           s.id AS "sourceId", s.file_key AS "sourceFileKey", s.size_bytes AS "sourceSizeBytes", s.media AS "sourceMedia"
    FROM artifacts a
    JOIN artifact_versions v ON v.artifact_id = a.id AND v.work_id IS NULL
    JOIN artifact_versions s ON s.artifact_id = a.id AND s.number < v.number
      AND s.number = substring(v.summary from '^Restored version ([1-9][0-9]{0,8})$')::int
    WHERE a.owner_id = ${userId}
    UNION ALL
    SELECT v.id, v.file_key, v.size_bytes, v.media, s.id, s.file_key, s.size_bytes, s.media
    FROM artifacts a
    JOIN artifacts o ON o.id = a.copied_from_id AND o.owner_id = a.owner_id
    JOIN artifact_versions v ON v.artifact_id = a.id AND v.number = 1 AND v.work_id IS NULL
    JOIN artifact_versions s ON s.artifact_id = o.id
      AND s.number = substring(v.summary from '^Copy of version ([1-9][0-9]{0,8})$')::int
    WHERE a.owner_id = ${userId}`;
  if (!candidates.length) return true;
  const order = await prisma.artifactVersion.findMany({ where: { id: { in: candidates.map((row) => row.id) } }, select: { id: true }, orderBy: [{ createdAt: 'asc' }, { number: 'asc' }] });
  let complete = true;
  for (const { id } of order) {
    const row = candidates.find((candidate) => candidate.id === id)!;
    let same = row.sizeBytes === row.sourceSizeBytes && isDeepStrictEqual(carried(row.media), carried(row.sourceMedia));
    if (same) {
      try {
        same = (await files.get(row.fileKey)) === (await files.get(row.sourceFileKey));
      } catch {
        // Not known yet: left blank, and looked at again the next time
        complete = false;
        continue;
      }
    }
    const source = same ? await prisma.artifactVersion.findUnique({ where: { id: row.sourceId }, select: { workId: true } }) : null;
    await prisma.artifactVersion.updateMany({ where: { id, workId: null }, data: { workId: same ? (source?.workId ?? row.sourceId) : id } });
  }
  return complete;
}

/** Never throws: nothing a person asked for is refused because this bookkeeping could not be done. */
export async function reconcileWork(userId: string, files: Files): Promise<void> {
  try {
    // What is left unsettled is not copied onto Library revisions or marks: it is all done once it can be
    if (!(await settleRestoresAndCopies(userId, files))) return;
    // A team Library revision names the page and version it was taken from
    await prisma.$executeRaw`
      UPDATE library_item_versions l SET work_id = COALESCE(s.work_id, s.id)
      FROM library_items i, artifact_versions s, artifacts a
      WHERE l.work_id IS NULL AND i.id = l.item_id AND s.artifact_id = i.source_artifact_id AND s.number = l.source_version
        AND a.id = s.artifact_id AND (a.owner_id = ${userId} OR l.added_by_id = ${userId})`;
    // What people can already see stays seen on every row holding the same work, so deleting one page does not make a copy new
    await prisma.$executeRaw`
      UPDATE artifact_versions v SET shown_before = true
      FROM artifacts a
      WHERE a.id = v.artifact_id AND a.owner_id = ${userId} AND NOT v.shown_before AND COALESCE(v.work_id, v.id) IN (
        SELECT COALESCE(s.work_id, s.id)
        FROM artifact_versions s JOIN artifacts b ON b.id = s.artifact_id
        WHERE b.owner_id = ${userId} AND (s.published_at IS NOT NULL
          OR (b.open_scope = 'link' AND b.follows_latest AND b.published_version IS NULL))
        UNION
        SELECT work_id FROM library_item_versions WHERE added_by_id = ${userId} AND work_id IS NOT NULL)`;
  } catch (error) {
    console.error('[DailyPublishing] Could not look at earlier versions:', error instanceof Prisma.PrismaClientKnownRequestError ? error.code : error instanceof Error ? error.name : 'unknown');
  }
}
