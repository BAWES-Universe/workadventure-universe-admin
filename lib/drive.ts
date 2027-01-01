import * as Sentry from '@sentry/nextjs';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getServerLimits } from '@/lib/bot-limits';
import { likeLiteral, cleanSearch } from '@/lib/brick-files';
import { readCopy } from '@/lib/computer-browse';
import { readFilesList } from '@/lib/computer-files';
import { driveLimitBytes } from '@/lib/drive-limits';
import { driveUsage, type DriveParts } from '@/lib/drive-usage';
import { moveToTrash, trashSize } from '@/lib/drive-trash';
import { inStoredDeletes } from '@/lib/brick-files';
import { openRequestFor } from '@/lib/meter-requests';

/**
 * The Drive (approved items 28 and 36): everything a person's Bricks keep for them, in one place. Only their own: every
 * read and every change is by their user id, and nothing here turns a computer on.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** What "Recent" shows. */
export const RECENT_SHOWN = 6;
/** The most a search answers. */
export const FOUND_MAX = 50;

export type DriveStore = { bucket: string; fileId: string } | { url: string };

export type DriveItem =
  | { type: 'file'; id: string; botId: string; name: string; kind: string; sizeBytes: number | null; at: string; from: 'you' | 'brick'; fromEncryptedChat: boolean; store: DriveStore }
  | { type: 'page'; id: string; botId: string; name: string; at: string }
  | { type: 'folder'; botId: string; name: string; files: number; at: string };

export interface DriveOverview {
  used: number;
  /** Null until a super admin typed an amount. */
  limit: number | null;
  /** They pressed Get more and nobody answered yet. */
  asked: boolean;
  parts: DriveParts;
  bricks: { id: string; name: string; bytes: number }[];
  recent: DriveItem[];
}

async function myBricks(userId: string): Promise<{ id: string; name: string }[]> {
  return prisma.bot.findMany({ where: { ownerId: userId, roomId: null, deletedAt: null }, select: { id: true, name: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
}

async function liveFileWhere(userId: string, botIds: string[], now: Date): Promise<Prisma.BotFileWhereInput> {
  const { files } = await getServerLimits();
  const filled = (field: 'bucket' | 'fileId' | 'url'): Prisma.BotFileWhereInput => ({ AND: [{ [field]: { not: null } }, { [field]: { not: '' } }] });
  return {
    ownerId: userId,
    botId: { in: botIds },
    source: { in: ['bot', 'person'] },
    AND: [
      { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      ...(files.findable > 0 ? [{ createdAt: { gte: new Date(now.getTime() - files.findable * DAY_MS) } }] : []),
      { OR: [{ AND: [filled('bucket'), filled('fileId')] }, filled('url')] },
    ],
  };
}

async function filesNewest(where: Prisma.BotFileWhereInput, take: number): Promise<DriveItem[]> {
  const rows = await prisma.botFile.findMany({
    where,
    select: { id: true, botId: true, name: true, fromEncryptedChat: true, kind: true, sizeBytes: true, source: true, bucket: true, fileId: true, url: true, createdAt: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take,
  });
  return rows.map((row) => ({
    type: 'file',
    id: row.id,
    botId: row.botId,
    name: row.name,
    kind: row.kind,
    sizeBytes: row.sizeBytes,
    at: row.createdAt.toISOString(),
    from: row.source === 'person' ? 'you' : 'brick',
    fromEncryptedChat: row.fromEncryptedChat,
    store: row.bucket && row.fileId ? { bucket: row.bucket, fileId: row.fileId } : { url: row.url as string },
  }));
}

async function pagesNewest(userId: string, botIds: string[], now: Date, take: number, words = ''): Promise<DriveItem[]> {
  const rows = await prisma.artifact.findMany({
    where: {
      ownerId: userId,
      makerBotId: { in: botIds },
      AND: [{ OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }],
      ...(words ? { title: { contains: likeLiteral(words), mode: 'insensitive' } } : {}),
    },
    select: { id: true, makerBotId: true, title: true, updatedAt: true },
    orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
    take,
  });
  return rows.map((row) => ({ type: 'page', id: row.id, botId: row.makerBotId, name: row.title, at: row.updatedAt.toISOString() }));
}

/** The top folders of each computer, from the list Orbit keeps of it: the newest change and how many files. */
async function foldersNewest(botIds: string[]): Promise<DriveItem[]> {
  const computers = await prisma.brickComputer.findMany({ where: { botId: { in: botIds }, filesSavedAt: { not: null } }, select: { botId: true, filesList: true } });
  return computers.flatMap((computer) => {
    const folders = new Map<string, { files: number; at: string }>();
    for (const item of readFilesList(computer.filesList)?.items ?? []) {
      const cut = item.path.indexOf('/');
      if (cut <= 0 || item.path.startsWith('.')) continue;
      const name = item.path.slice(0, cut);
      const held = folders.get(name);
      folders.set(name, { files: (held?.files ?? 0) + 1, at: held && held.at > item.modifiedAt ? held.at : item.modifiedAt });
    }
    return [...folders].map(([name, folder]): DriveItem => ({ type: 'folder', botId: computer.botId, name, files: folder.files, at: folder.at }));
  });
}

const newestFirst = (items: DriveItem[], take: number) => items.sort((a, b) => b.at.localeCompare(a.at)).slice(0, take);

export async function driveOverview(userId: string, now: Date = new Date()): Promise<DriveOverview> {
  const [bricks, usage, limit, asked] = await Promise.all([myBricks(userId), driveUsage(userId, now), driveLimitBytes(userId), openRequestFor(userId, 'storage')]);
  const ids = bricks.map((brick) => brick.id);
  const [files, pages, folders] = await Promise.all([filesNewest(await liveFileWhere(userId, ids, now), RECENT_SHOWN), pagesNewest(userId, ids, now, RECENT_SHOWN), foldersNewest(ids)]);
  const bytesOf = new Map(usage.bricks.map((share) => [share.botId, share.bytes]));
  return {
    used: usage.used,
    limit,
    asked: asked !== null,
    parts: usage.parts,
    bricks: bricks.map((brick) => ({ ...brick, bytes: bytesOf.get(brick.id) ?? 0 })),
    recent: newestFirst([...files, ...pages, ...folders], RECENT_SHOWN),
  };
}

/** "Search your Drive": files and Pages by name, across every Brick. */
export async function driveSearch(userId: string, query: string | null, now: Date = new Date()): Promise<DriveItem[]> {
  const words = cleanSearch(query);
  if (!words) return [];
  const ids = (await myBricks(userId)).map((brick) => brick.id);
  const where = await liveFileWhere(userId, ids, now);
  const [files, pages] = await Promise.all([
    filesNewest({ AND: [where, { name: { contains: likeLiteral(words), mode: 'insensitive' } }] }, FOUND_MAX),
    pagesNewest(userId, ids, now, FOUND_MAX, words),
  ]);
  return newestFirst([...files, ...pages], FOUND_MAX);
}

// Same file twice: rows of one Brick with the same content fingerprint and the same maker, among those the Brick can still find.
// The newest stays, so the one kept is the one that lasts longest. A copy is only counted as extra when nothing goes with it and
// nobody reads more than before:
// - joined with the kept one, its viewers read the kept one's name, caption and request, so those must match unless every one
//   of them saw the kept one already;
// - a copy others saw in another chat stays, as the kept one would not work for them there;
// - a copy whose text was read, or whose file is stored here, stays when the kept one has no text or is only a link.
const copiesOf = (userId: string, since: Date | null) => Prisma.sql`
  SELECT f.id, f.keep_id, f.bucket, f.file_id, f.url,
         -- A copy that opens the very same stored file as the one kept takes no room of its own
         CASE WHEN f.bucket = f.first_bucket AND f.file_id = f.first_file AND f.bucket <> '' THEN 0 ELSE f.size_bytes END AS size_bytes
  FROM (
    SELECT id, bucket, file_id, url, size_bytes,
           ROW_NUMBER() OVER same AS place,
           FIRST_VALUE(id) OVER same AS keep_id,
           FIRST_VALUE(bucket) OVER same AS first_bucket,
           FIRST_VALUE(file_id) OVER same AS first_file,
           name, seen_by, FIRST_VALUE(name) OVER same AS keep_name, FIRST_VALUE(seen_by) OVER same AS keep_seen,
           line, FIRST_VALUE(line) OVER same AS keep_line, made_prompt, FIRST_VALUE(made_prompt) OVER same AS keep_prompt,
           chat_kind, FIRST_VALUE(chat_kind) OVER same AS keep_chat_kind, chat_ref, FIRST_VALUE(chat_ref) OVER same AS keep_chat_ref,
           text_state, FIRST_VALUE(text_state) OVER same AS keep_text
    FROM bot_files
    WHERE owner_id = ${userId} AND sha256 IS NOT NULL AND source IN ('bot', 'person') AND expires_at IS NULL
      -- Only on their own Bricks: what they sent someone else's Brick is not theirs to tidy
      AND bot_id IN (SELECT id FROM bots WHERE owner_id = ${userId} AND room_id IS NULL AND deleted_at IS NULL)
      AND (${since}::timestamp IS NULL OR created_at >= ${since}::timestamp)
    WINDOW same AS (PARTITION BY bot_id, sha256, source, from_encrypted_chat ORDER BY created_at DESC, id DESC)
  ) f
  WHERE f.place > 1
    AND (f.seen_by <@ f.keep_seen
         OR (f.name = f.keep_name AND f.line IS NOT DISTINCT FROM f.keep_line AND f.made_prompt IS NOT DISTINCT FROM f.keep_prompt))
    AND (cardinality(f.seen_by) <= 1 OR (f.chat_kind = f.keep_chat_kind AND f.chat_ref = f.keep_chat_ref))
    AND NOT (f.text_state = 'kept' AND f.keep_text <> 'kept')
    AND NOT (COALESCE(f.bucket, '') <> '' AND COALESCE(f.first_bucket, '') = '')
    -- A copy with a file review stays: the review's notes go with its file and Deleted files does not bring them back
    AND NOT EXISTS (SELECT 1 FROM file_reviews r WHERE r.bot_file_id = f.id)`;

type Copy = { id: string; keep_id: string; bucket: string | null; file_id: string | null; url: string | null; size_bytes: number | null };

async function findableSince(now: Date): Promise<Date | null> {
  const { files } = await getServerLimits();
  return files.findable > 0 ? new Date(now.getTime() - files.findable * DAY_MS) : null;
}

export async function copiesSize(userId: string, now: Date = new Date()): Promise<{ bytes: number; count: number }> {
  const since = await findableSince(now);
  const rows = await prisma.$queryRaw<{ bytes: bigint; count: bigint }[]>`
    WITH c AS (${copiesOf(userId, since)})
    -- One stored file that several extra rows open is freed once
    SELECT (SELECT COALESCE(SUM(GREATEST(one.size_bytes, 0)), 0)::bigint FROM (
              SELECT DISTINCT ON (COALESCE(NULLIF(bucket, '') || '/' || NULLIF(file_id, ''), NULLIF(url, ''), id)) size_bytes FROM c
              ORDER BY COALESCE(NULLIF(bucket, '') || '/' || NULLIF(file_id, ''), NULLIF(url, ''), id), size_bytes
            ) one) AS bytes,
           (SELECT COUNT(*)::bigint FROM c) AS count`;
  return { bytes: Number(rows[0]?.bytes ?? 0), count: Number(rows[0]?.count ?? 0) };
}

/**
 * Moves the extra copies to Deleted files, as any delete does. The one kept is usable everywhere any copy of it was: who saw a
 * copy is added to who saw it.
 */
export async function removeCopies(userId: string, now: Date = new Date()): Promise<number> {
  const since = await findableSince(now);
  const copies = await prisma.$queryRaw<Copy[]>(copiesOf(userId, since));
  let removed = 0;
  for (const chosen of copies) {
    removed += await inStoredDeletes(async (tx) => {
      // Looked at again with both rows held: a name, who saw it, its text or whose Brick it is may have changed since
      await tx.$queryRaw`SELECT "id" FROM "bot_files" WHERE "id" IN (${chosen.id}, ${chosen.keep_id}) ORDER BY "id" FOR UPDATE`;
      const [copy] = await tx.$queryRaw<Copy[]>`SELECT * FROM (${copiesOf(userId, since)}) c WHERE c.id = ${chosen.id}`;
      if (!copy || copy.keep_id !== chosen.keep_id) return 0;
      await tx.$executeRaw`
        UPDATE "bot_files" k SET "seen_by" = ARRAY(SELECT DISTINCT unnest(k."seen_by" || c."seen_by"))
        FROM "bot_files" c WHERE k."id" = ${copy.keep_id} AND c."id" = ${copy.id}`;
      // The one to keep went meanwhile: this one is the last, so it stays
      if (!(await tx.botFile.count({ where: { id: copy.keep_id, ownerId: userId } }))) return 0;
      return (await moveToTrash(tx, copy.id, userId, now)) ? 1 : 0;
    });
  }
  return removed;
}

export async function clearableNow(userId: string): Promise<{ trash: { bytes: number; count: number }; copies: { bytes: number; count: number } }> {
  const [trash, copies] = await Promise.all([trashSize(userId), copiesSize(userId)]);
  return { trash, copies };
}

/** How long "Free up space" waits for one computer's saved copy to be read before it says "still looking". */
const LOOK_MS = 4_000;

export interface Leftovers {
  bytes: number;
  /** A saved copy is still being read: ask again. */
  looking: boolean;
  /** The Bricks that have some, biggest first. */
  bricks: { id: string; name: string; bytes: number }[];
}

/** What building leftovers take on the person's computers, from their last saved copies. Never turns one on. */
export async function leftoversSize(userId: string): Promise<Leftovers> {
  return (await lookAtComputers(userId)).found;
}

/** The same, and which Bricks' saved copies are still being read. */
async function lookAtComputers(userId: string): Promise<{ found: Leftovers; reading: { id: string; name: string }[] }> {
  const reading: { id: string; name: string }[] = [];
  const bricks = await myBricks(userId);
  // One already asked to be cleared is not counted again
  const computers = await prisma.brickComputer.findMany({
    where: { botId: { in: bricks.map((brick) => brick.id) }, filesSavedAt: { not: null }, clearLeftoversAt: null },
    select: { botId: true },
  });
  const names = new Map(bricks.map((brick) => [brick.id, brick.name]));
  const found: Leftovers = { bytes: 0, looking: false, bricks: [] };
  // Looked at all together: one after another, every copy still being read held the whole answer LOOK_MS longer
  const looked = await Promise.all(
    computers.map(async ({ botId }) => ({
      botId,
      // One saved copy that cannot be read hides only its own leftovers, never the rest of what can be cleared
      read: await readCopy(botId, LOOK_MS, userId).catch((error) => {
        Sentry.captureException(error, { tags: { area: 'drive', step: 'leftovers' } });
        return null;
      }),
    })),
  );
  for (const { botId, read } of looked) {
    if (!read) continue;
    if (read.state === 'preparing') {
      found.looking = true;
      reading.push({ id: botId, name: names.get(botId) as string });
    }
    if (read.state !== 'ready' || read.index.leftovers <= 0) continue;
    found.bytes += read.index.leftovers;
    found.bricks.push({ id: botId, name: names.get(botId) as string, bytes: read.index.leftovers });
  }
  found.bricks.sort((a, b) => b.bytes - a.bytes);
  return { found, reading };
}

/**
 * Asks for the leftovers of these computers to be removed. A computer is never turned on for it: it happens the next time
 * each one starts. Returns the names of those Bricks.
 */
export async function queueLeftovers(userId: string, now: Date = new Date()): Promise<string[]> {
  const { found, reading } = await lookAtComputers(userId);
  // A copy still being read is asked for too: the computer removes by the same rules, and the ask would otherwise be lost
  const asked = [...found.bricks, ...reading];
  for (const brick of asked) {
    // By the owner again in the write itself: a Brick that changed hands meanwhile is left alone
    await prisma.brickComputer.updateMany({ where: { botId: brick.id, bot: { ownerId: userId } }, data: { clearLeftoversAt: now } });
  }
  return asked.map((brick) => brick.name);
}
