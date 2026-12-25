import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getServerLimits } from '@/lib/bot-limits';
import { likeLiteral, cleanSearch } from '@/lib/brick-files';
import { readCopy } from '@/lib/computer-browse';
import { readFilesList } from '@/lib/computer-files';
import { driveLimitBytes } from '@/lib/drive-limits';
import { driveUsage, type DriveParts } from '@/lib/drive-usage';
import { lockStored, releaseStored, trashSize } from '@/lib/drive-trash';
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
  | { type: 'file'; id: string; botId: string; name: string; kind: string; sizeBytes: number | null; at: string; from: 'you' | 'brick'; store: DriveStore }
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
    select: { id: true, botId: true, name: true, kind: true, sizeBytes: true, source: true, bucket: true, fileId: true, url: true, createdAt: true },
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

// Same file twice: rows of one Brick whose content has the same fingerprint. The oldest of them stays.
const COPIES = (userId: string) => Prisma.sql`
  SELECT f.id, f.bot_id, f.bucket, f.file_id,
         -- A copy that opens the very same stored file as the one kept takes no room of its own
         CASE WHEN f.bucket = f.first_bucket AND f.file_id = f.first_file AND f.bucket <> '' THEN 0 ELSE f.size_bytes END AS size_bytes
  FROM (
    SELECT id, bot_id, bucket, file_id, size_bytes,
           ROW_NUMBER() OVER (PARTITION BY bot_id, sha256 ORDER BY created_at, id) AS place,
           FIRST_VALUE(bucket) OVER (PARTITION BY bot_id, sha256 ORDER BY created_at, id) AS first_bucket,
           FIRST_VALUE(file_id) OVER (PARTITION BY bot_id, sha256 ORDER BY created_at, id) AS first_file
    FROM bot_files
    WHERE owner_id = ${userId} AND sha256 IS NOT NULL AND source IN ('bot', 'person') AND expires_at IS NULL
  ) f
  WHERE f.place > 1`;

type Copy = { id: string; bot_id: string; bucket: string | null; file_id: string | null; size_bytes: number | null };

export async function copiesSize(userId: string): Promise<{ bytes: number; count: number }> {
  const rows = await prisma.$queryRaw<{ bytes: bigint; count: bigint }[]>`
    SELECT COALESCE(SUM(GREATEST(c.size_bytes, 0)), 0)::bigint AS bytes, COUNT(*)::bigint AS count FROM (${COPIES(userId)}) c`;
  return { bytes: Number(rows[0]?.bytes ?? 0), count: Number(rows[0]?.count ?? 0) };
}

/** Removes the extra copies for good. The Brick keeps one of each. */
export async function removeCopies(userId: string): Promise<number> {
  const copies = await prisma.$queryRaw<Copy[]>(COPIES(userId));
  let removed = 0;
  for (const copy of copies) {
    removed += await prisma.$transaction(async (tx) => {
      if (copy.bucket && copy.file_id) await lockStored(tx, copy.bucket, copy.file_id);
      const { count } = await tx.botFile.deleteMany({ where: { id: copy.id, ownerId: userId } });
      if (count) await releaseStored(tx, copy.bot_id, copy.bucket, copy.file_id);
      return count;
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
  const bricks = await myBricks(userId);
  // One already asked to be cleared is not counted again
  const computers = await prisma.brickComputer.findMany({
    where: { botId: { in: bricks.map((brick) => brick.id) }, filesSavedAt: { not: null }, clearLeftoversAt: null },
    select: { botId: true },
  });
  const names = new Map(bricks.map((brick) => [brick.id, brick.name]));
  const found: Leftovers = { bytes: 0, looking: false, bricks: [] };
  for (const { botId } of computers) {
    const read = await readCopy(botId, LOOK_MS, userId);
    if (read.state === 'preparing') found.looking = true;
    if (read.state !== 'ready' || read.index.leftovers <= 0) continue;
    found.bytes += read.index.leftovers;
    found.bricks.push({ id: botId, name: names.get(botId) as string, bytes: read.index.leftovers });
  }
  found.bricks.sort((a, b) => b.bytes - a.bytes);
  return found;
}

/**
 * Asks for the leftovers of these computers to be removed. A computer is never turned on for it: it happens the next time
 * each one starts. Returns the names of those Bricks.
 */
export async function queueLeftovers(userId: string, now: Date = new Date()): Promise<string[]> {
  const found = await leftoversSize(userId);
  for (const brick of found.bricks) {
    // By the owner again in the write itself: a Brick that changed hands meanwhile is left alone
    await prisma.brickComputer.updateMany({ where: { botId: brick.id, bot: { ownerId: userId } }, data: { clearLeftoversAt: now } });
  }
  return found.bricks.map((brick) => brick.name);
}
