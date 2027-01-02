import { Prisma, type BotFile } from '@prisma/client';
import { prisma } from '@/lib/db';
import { dropTrashedCopy, goingCopies, idsALinkHolds, inStoredDeletes } from '@/lib/brick-files';
import { getServerLimits } from '@/lib/bot-limits';

/**
 * Deleted files (the Drive, approved item 28): a file a person deletes is kept 30 days, the usual time of a file manager's
 * bin, and can be put back. The Brick stops having it at once: its row leaves bot_files, and everything needed to put it
 * back waits in drive_trash. The stored file is taken out of the uploader when the entry is cleared or its days pass.
 */

export const TRASH_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Entries removed in one pass, so no pass is long. */
const PURGE_BATCH = 100;

type Kept = Omit<BotFile, 'createdAt' | 'expiresAt' | 'textState' | 'textChars'> & {
  createdAt: string;
  textState: string;
  textChars: number;
  parts: { number: number; start: number; text: string }[];
};

type Tx = Prisma.TransactionClient;

/** Moves a file row into the bin, inside the caller's transaction. False when it went meanwhile. */
export async function moveToTrash(tx: Tx, id: string, ownerId: string, now: Date): Promise<boolean> {
  // Held before it is read: a mark on its way to this row is waited for and comes along. One that comes later finds the entry
  await tx.$queryRaw`SELECT "id" FROM "bot_files" WHERE "id" = ${id} FOR UPDATE`;
  const row = await tx.botFile.findUnique({ where: { id }, include: { parts: { select: { number: true, start: true, text: true }, orderBy: { number: 'asc' } } } });
  if (!row) return false;
  const deleted = await tx.botFile.deleteMany({ where: { id } });
  if (deleted.count === 0) return false;
  await tx.driveTrash.create({
    data: {
      id: row.id,
      ownerId,
      botId: row.botId,
      name: row.name,
      kind: row.kind,
      sizeBytes: row.sizeBytes,
      bucket: row.bucket,
      fileId: row.fileId,
      row: row as unknown as Prisma.InputJsonValue,
      deletedAt: now,
    },
  });
  return true;
}

export interface TrashedFile {
  id: string;
  botId: string;
  name: string;
  kind: string;
  sizeBytes: number | null;
  deletedAt: string;
}

const since = (now: Date) => new Date(now.getTime() - TRASH_DAYS * DAY_MS);

export async function listTrash(userId: string, now: Date = new Date()): Promise<TrashedFile[]> {
  const rows = await prisma.driveTrash.findMany({
    where: { ownerId: userId, deletedAt: { gt: since(now) } },
    select: { id: true, botId: true, name: true, kind: true, sizeBytes: true, deletedAt: true },
    orderBy: [{ deletedAt: 'desc' }, { id: 'desc' }],
    take: 200,
  });
  return rows.map((row) => ({ ...row, deletedAt: row.deletedAt.toISOString() }));
}

/** What clearing the bin would free: the stored files no live file still opens. */
export async function trashSize(userId: string): Promise<{ bytes: number; count: number }> {
  const rows = await prisma.$queryRaw<{ bytes: bigint; count: bigint }[]>`
    -- One stored file that several entries name is freed once
    SELECT (SELECT COALESCE(SUM(kept.bytes), 0)::bigint FROM (
              SELECT DISTINCT ON (COALESCE(NULLIF(t.bucket, '') || '/' || NULLIF(t.file_id, ''), NULLIF(t."row"->>'url', ''), t.id))
                     CASE WHEN EXISTS (SELECT 1 FROM bot_files f WHERE f.bucket = t.bucket AND f.file_id = t.file_id AND t.bucket <> '')
                          THEN 0 ELSE GREATEST(t.size_bytes, 0) END AS bytes
              FROM drive_trash t WHERE t.owner_id = ${userId}
              ORDER BY COALESCE(NULLIF(t.bucket, '') || '/' || NULLIF(t.file_id, ''), NULLIF(t."row"->>'url', ''), t.id)
            ) kept) AS bytes,
           (SELECT COUNT(*)::bigint FROM drive_trash WHERE owner_id = ${userId}) AS count`;
  return { bytes: Number(rows[0]?.bytes ?? 0), count: Number(rows[0]?.count ?? 0) };
}

/** Puts a deleted file back with its Brick, under its old short id. False when it is not theirs or has gone. */
export async function restoreFile(userId: string, id: string, now: Date = new Date()): Promise<boolean> {
  const { findable } = (await getServerLimits()).files;
  // In turn with every delete of a stored file, so none is handed out while it comes back
  return inStoredDeletes(async (tx) => {
    const found = await tx.driveTrash.findFirst({ where: { id, ownerId: userId, deletedAt: { gt: since(now) } } });
    if (!found) return false;
    // The owner's turn comes before the entry's lock, as for whoever marks entries: the row put back takes this turn too
    // (keep_file_origin), and taken after the entry's lock the two could wait on each other
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('file-origin:' || ${userId}, 0))`;
    // Read again under the row's own lock: a Forget may have taken a name off it meanwhile, and it must stay off
    await tx.$queryRaw`SELECT "id" FROM "drive_trash" WHERE "id" = ${id} FOR UPDATE`;
    const entry = await tx.driveTrash.findFirst({ where: { id } });
    if (!entry) return false;
    // Nothing comes to name a stored file that is on its way out of the uploader
    const kept = entry.row as unknown as Kept;
    const stored = kept.fileId ? [kept.fileId] : idsALinkHolds(kept.url);
    if (stored.length > 0 && (await goingCopies(tx, stored)).size > 0) return false;
    const { count } = await tx.driveTrash.deleteMany({ where: { id } });
    if (count === 0) return false;
    const { parts = [], ...row } = entry.row as unknown as Kept;
    // Read to the end before it was deleted keeps its text; one still being read starts as unread (those pieces stopped coming)
    const textKept = row.textState === 'kept';
    // One whose days to be found ran out while it was here starts them again: the next tidy-up would remove it for good
    const added = new Date(row.createdAt);
    const createdAt = findable > 0 && now.getTime() - added.getTime() >= findable * DAY_MS ? now : added;
    await tx.botFile.create({
      data: { ...row, createdAt, expiresAt: null, textState: textKept ? 'kept' : 'none', textChars: textKept ? row.textChars : 0 },
    });
    if (textKept && parts.length) await tx.botFilePart.createMany({ data: parts.map((part) => ({ botFileId: row.id, ...part })) });
    return true;
  });
}

/** Removes the matching entries for good, releasing their stored files. Returns how many went. */
export async function purgeTrash(where: Prisma.DriveTrashWhereInput, take: number = PURGE_BATCH): Promise<number> {
  const entries = await prisma.driveTrash.findMany({ where, select: { id: true, row: true, deletedAt: true }, take });
  let removed = 0;
  for (const entry of entries) {
    removed += await inStoredDeletes(async (tx) => {
      // This very deletion, and still one the caller asked for: a file put back and deleted again meanwhile starts its 30 days over
      const { count } = await tx.driveTrash.deleteMany({ where: { AND: [where, { id: entry.id, deletedAt: entry.deletedAt }] } });
      if (count) await dropTrashedCopy(tx, entry.row);
      return count;
    });
  }
  return removed;
}

/** Everything in a person's bin, now ("Clear"). */
export async function emptyTrash(userId: string): Promise<number> {
  let all = 0;
  for (;;) {
    const some = await purgeTrash({ ownerId: userId });
    all += some;
    if (some === 0) return all;
  }
}

/** Entries whose 30 days passed, and those of an account that is gone. */
export async function purgeOldTrash(now: Date = new Date()): Promise<number> {
  const old = await purgeTrash({ deletedAt: { lte: since(now) } });
  const orphans = await prisma.$queryRaw<{ id: string }[]>`
    SELECT t.id FROM drive_trash t WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = t.owner_id) LIMIT ${PURGE_BATCH}`;
  return old + (orphans.length ? await purgeTrash({ id: { in: orphans.map((row) => row.id) } }) : 0);
}

const SWEEP_EVERY_MS = 60 * 60_000;
const SLOT = Symbol.for('universe.drive.trash-sweep');
const slot = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;

/** Clears what is due every hour, so it does not wait for someone to use a file. Started once a process; never throws. */
export function startDriveSweep(): void {
  if (slot[SLOT]) return;
  const timer = setInterval(() => {
    void (async () => {
      while ((await purgeOldTrash()) >= PURGE_BATCH);
    })().catch((error) => console.error('[Drive] Could not clear old deleted files:', error instanceof Error ? error.message : 'unknown'));
  }, SWEEP_EVERY_MS);
  timer.unref?.();
  slot[SLOT] = timer;
}
