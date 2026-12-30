import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import type { FileLimits } from '@/lib/bot-files';
import { moveToTrash } from '@/lib/drive-trash';
import { resultTotalsOf, resultsOf, type ResultDelivery } from '@/lib/computer-file-cards';

/**
 * A Brick's files in one place (game #2003): what it made for its person, what they sent it, and, later, what is on its
 * computer. It is the owner's view of their own Brick and only theirs: every row is the person's own file of this Brick,
 * so a link to one is handed to nobody else, whoever manages or pays for the Brick. What a file is open to stays what it
 * was (a file sent in a bubble is not made private by being listed here, and one never becomes more open).
 *
 * The browser can look and download. It changes nothing but one thing: a file the person sent can be deleted.
 */

/** How a file was shared when it came in: only the Brick and the person, or in a nearby chat with other people there. */
export type FileAudience = 'you' | 'chat';

export interface BrickFile {
  id: string;
  name: string;
  kind: string;
  sizeBytes: number | null;
  /** When it came, ISO. */
  at: string;
  audience: FileAudience;
  /** Where to open it. The game builds the lasting link of an uploader file; a link is a link. */
  store: { bucket: string; fileId: string } | { url: string };
}

/**
 * What is kept of the files on the Brick's computer, from Orbit's own record (game #2000). Never read from the computer
 * itself: looking at files never starts a computer that is off, and a resting one is not woken to be listed. Null until a
 * copy of them was saved. Browsing and downloading read that copy (lib/computer-browse).
 */
export interface BrickComputerFiles {
  /** `on` while Computer is on (working or resting), `off` once it is turned off. */
  state: 'on' | 'resting' | 'off';
  /**
   * Unknown: the saved copy keeps no count, and the list taken when a job ends is of another moment and stops at 200. So
   * `count` below has none of them either.
   */
  files: null;
  bytes: number;
  /** When the last copy was saved, ISO. */
  savedAt: string | null;
}

/** A file the Brick's computer made for its owner: theirs in Files whether or not the chat took it (`delivery`). */
export interface BrickComputerResult {
  id: string;
  name: string;
  sizeBytes: number;
  /** The job it came from, as the bar showed it. */
  job: string;
  /** When it was made, ISO. */
  at: string;
  delivery: ResultDelivery;
}

export interface BrickFiles {
  /**
   * The latest files it made for them. `total` counts every file it made and every artifact it made; `fileTotal` only
   * the files. `nextCursor` asks for the older files (see `listBrickFilesPage`); null when these are all of them.
   */
  made: { files: BrickFile[]; total: number; artifacts: number; fileTotal: number; nextCursor: string | null };
  /** What they sent it: the latest page, with every one counted. `nextCursor` asks for the older ones. */
  sent: { files: BrickFile[]; total: number; nextCursor: string | null };
  computer: BrickComputerFiles | null;
  /** What its computer made for them (its results), newest first. */
  results: BrickComputerResult[];
  /** Files and bytes in all (made, sent and on the computer), for the line under "Files". */
  count: number;
  bytes: number;
}

/** One page of one list: the files, how many there are in all (matching the search, if any), and where the next page starts. */
export interface BrickFilesPage {
  section: FileSection;
  files: BrickFile[];
  total: number;
  nextCursor: string | null;
}

export type FileSection = 'made' | 'sent';

/** The latest files it made that the first answer names; the older ones are the same list, one tap away. */
export const MADE_SHOWN = 2;
/** The most files one answer lists, however many are asked for: every query stays this small, the list goes on by cursor. */
export const FILES_PAGE = 50;
/** The longest search that is used; more is cut. */
export const SEARCH_MAX_LENGTH = 100;

type Row = {
  id: string;
  name: string;
  kind: string;
  sizeBytes: number | null;
  bucket: string | null;
  fileId: string | null;
  url: string | null;
  chatKind: string;
  seenBy: string[];
  expiresAt: Date | null;
  createdAt: Date;
};

const SELECT = { id: true, name: true, kind: true, sizeBytes: true, bucket: true, fileId: true, url: true, chatKind: true, seenBy: true, expiresAt: true, createdAt: true } as const;

/**
 * In a direct message nobody else is there. In a nearby chat, only the sender is named when nobody else was. An empty
 * list means nothing was recorded (a file from before it was), and the page never says "only you" for what it cannot know.
 */
export function audienceOf(row: Pick<Row, 'chatKind' | 'seenBy'>): FileAudience {
  if (row.chatKind === 'dm') return 'you';
  return row.seenBy.length === 1 ? 'you' : 'chat';
}

function viewOf(row: Row): BrickFile | null {
  const store = row.bucket && row.fileId ? { bucket: row.bucket, fileId: row.fileId } : row.url ? { url: row.url } : null;
  // A file with nowhere to open it is not a file the person can use
  if (!store) return null;
  return { id: row.id, name: row.name, kind: row.kind, sizeBytes: row.sizeBytes, at: row.createdAt.toISOString(), audience: audienceOf(row), store };
}

const SOURCE = { made: 'bot', sent: 'person' } as const;
const DAY = 24 * 60 * 60 * 1000;

/**
 * Which rows are the person's live files of one section, as the database reads them (the same rule as `hasGone` and
 * `viewOf`, so a count and a page never disagree): theirs, of this Brick, not expired, inside the days files stay
 * findable, with somewhere to open them, and (for a search) with the words in the name.
 */
export function liveWhere(botId: string, userId: string, section: FileSection, limits: FileLimits, now: Date, search = ''): Prisma.BotFileWhereInput {
  const filled = (field: 'bucket' | 'fileId' | 'url'): Prisma.BotFileWhereInput => ({ AND: [{ [field]: { not: null } }, { [field]: { not: '' } }] });
  return {
    botId,
    ownerId: userId,
    source: SOURCE[section],
    AND: [
      { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      ...(limits.findable > 0 ? [{ createdAt: { gte: new Date(now.getTime() - limits.findable * DAY) } }] : []),
      { OR: [{ AND: [filled('bucket'), filled('fileId')] }, filled('url')] },
      ...(search ? [{ name: { contains: likeLiteral(search), mode: 'insensitive' as const } }] : []),
    ],
  };
}

/** The words as a literal piece of a name: `%` and `_` are characters in a file name, never wildcards, and `\\` is itself. */
export const likeLiteral = (words: string): string => words.replace(/[\\%_]/g, (character) => `\\${character}`);

/** What someone typed to search for, trimmed and cut, without the characters the database can't search for. Empty: no search. */
export function cleanSearch(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\u0000/g, '').trim().slice(0, SEARCH_MAX_LENGTH).trim();
}

/** Where a page starts: the moment and id of the last file of the page before. Opaque to the caller. */
export function encodeCursor(row: Pick<Row, 'createdAt' | 'id'>): string {
  return Buffer.from(`${row.createdAt.getTime()}:${row.id}`).toString('base64url');
}

/** The place a cursor names, or null when it is not one this list gave out. */
export function decodeCursor(cursor: string): { at: Date; id: string } | null {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(cursor)) return null;
  const match = /^(\d{1,16}):([^:\u0000]{1,100})$/.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (!match) return null;
  const at = new Date(Number(match[1]));
  return Number.isNaN(at.getTime()) ? null : { at, id: match[2] };
}

export const pageSizeOf = (asked: number | null | undefined) => (typeof asked === 'number' && Number.isInteger(asked) && asked >= 1 ? Math.min(asked, FILES_PAGE) : FILES_PAGE);

async function readPage(
  where: Prisma.BotFileWhereInput,
  after: { at: Date; id: string } | null,
  take: number,
): Promise<{ files: BrickFile[]; nextCursor: string | null }> {
  // After the last file the person saw, by where it sits in the list and never by the file itself: a file deleted
  // meanwhile, even the one the cursor names, leaves every other file where it was
  const placed: Prisma.BotFileWhereInput = after ? { AND: [where, { OR: [{ createdAt: { lt: after.at } }, { createdAt: after.at, id: { lt: after.id } }] }] } : where;
  const rows = await prisma.botFile.findMany({ where: placed, select: SELECT, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: take + 1 });
  const shown = rows.slice(0, take);
  return { files: shown.flatMap((row) => viewOf(row) ?? []), nextCursor: rows.length > take ? encodeCursor(shown[shown.length - 1]) : null };
}

async function totalOf(where: Prisma.BotFileWhereInput): Promise<{ count: number; bytes: number }> {
  const { _count, _sum } = await prisma.botFile.aggregate({ where, _count: { _all: true }, _sum: { sizeBytes: true } });
  return { count: _count._all, bytes: _sum.sizeBytes ?? 0 };
}

/**
 * The person's files of one of their Bricks, the first look: the latest it made and the latest page of what they sent,
 * with every file counted. A file that has gone (a guest's, or past the days files stay findable) is not listed or
 * counted. The caller has checked the Brick is theirs. Every query is bounded: the older files come page by page from
 * `listBrickFilesPage`.
 */
export async function listBrickFiles(botId: string, userId: string, limits: FileLimits, now: Date = new Date()): Promise<BrickFiles> {
  const madeWhere = liveWhere(botId, userId, 'made', limits, now);
  const sentWhere = liveWhere(botId, userId, 'sent', limits, now);
  const [made, sent, madeTotal, sentTotal, artifacts, results, resultTotals, computer] = await Promise.all([
    readPage(madeWhere, null, MADE_SHOWN),
    readPage(sentWhere, null, FILES_PAGE),
    totalOf(madeWhere),
    totalOf(sentWhere),
    prisma.artifact.count({ where: { makerBotId: botId, ownerId: userId, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] } }),
    // What the Brick's computer made for the person: the latest of them, and all of them counted
    resultsOf(botId, userId),
    resultTotalsOf(botId, userId),
    computerOf(botId),
  ]);
  return {
    made: { ...made, total: madeTotal.count + artifacts, artifacts, fileTotal: madeTotal.count },
    sent: { ...sent, total: sentTotal.count },
    computer,
    results: results.map((result) => ({ id: result.id, name: result.name, sizeBytes: result.bytes, job: result.jobTitle, at: result.at.toISOString(), delivery: result.delivery })),
    count: madeTotal.count + sentTotal.count + resultTotals.count,
    bytes: madeTotal.bytes + sentTotal.bytes + resultTotals.bytes + (computer?.bytes ?? 0),
  };
}

/** What Orbit's own record says is kept of the computer's files. Null until a copy was saved: there is nothing to browse or download before that. */
async function computerOf(botId: string): Promise<BrickComputerFiles | null> {
  const row = await prisma.brickComputer.findUnique({ where: { botId }, select: { enabled: true, filesBytes: true, filesSavedAt: true } });
  if (!row?.filesSavedAt) return null;
  return {
    state: row.enabled ? 'on' : 'off',
    files: null,
    bytes: Number(row.filesBytes),
    savedAt: row.filesSavedAt.toISOString(),
  };
}

/**
 * One page of one list, for the person's files of one of their Bricks: the files the Brick made or the files they sent,
 * newest first, optionally only those with the words of a search in their name. The page starts after the `cursor` an
 * earlier page gave (none: the newest), holds at most `limit` files (never more than FILES_PAGE), and says how many
 * there are in all and where the next page starts (null: that was the last). Null for a cursor that is not one of ours.
 */
export async function listBrickFilesPage(
  botId: string,
  userId: string,
  limits: FileLimits,
  query: { section: FileSection; cursor?: string | null; search?: string | null; limit?: number | null },
  now: Date = new Date(),
): Promise<BrickFilesPage | null> {
  const after = query.cursor ? decodeCursor(query.cursor) : null;
  if (query.cursor && !after) return null;
  const where = liveWhere(botId, userId, query.section, limits, now, cleanSearch(query.search));
  const [page, total] = await Promise.all([readPage(where, after, pageSizeOf(query.limit)), totalOf(where)]);
  return { section: query.section, ...page, total: total.count };
}

/**
 * Delete a file the person sent their Brick. False when it is not one of theirs to delete: someone else's, one the Brick
 * made (those are the person's to keep, and are deleted from Your artifacts), or one that is gone. The Brick can no
 * longer find, read or send it. It waits 30 days in the person's Deleted files (lib/drive-trash.ts) with its text and its
 * stored file, and an uploader file goes to the removal list when it is cleared from there or those days pass.
 */
export async function deleteSentFile(botId: string, userId: string, fileId: string, now: Date = new Date()): Promise<boolean> {
  const row = await prisma.botFile.findFirst({ where: { id: fileId, botId, ownerId: userId, source: 'person' }, select: { id: true } });
  if (!row) return false;
  return inStoredDeletes((tx) => moveToTrash(tx, row.id, userId, now));
}

// As the uploader names a file it keeps: a UUID, with the file's extension
export const UPLOADER_FILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.[a-z0-9]{1,16})?$/i;
/** What a file kept as a link is listed under: the uploader takes a file out by its id alone, whatever its bucket. */
const LINK = 'link';

/**
 * Where the uploader's links start: its own address and the public addresses of its buckets, under the names the uploader
 * itself is set up with. A link anywhere else is no upload of ours, whatever it ends in.
 */
function uploaderAddresses(): string[] {
  return [process.env.UPLOADER_URL, process.env.S3_CDN_USER_REFS_PUBLIC_URL, process.env.S3_CDN_BOT_GENS_PUBLIC_URL].flatMap((value) => {
    try {
      const address = new URL(value?.trim() ?? '');
      return address.protocol === 'https:' || address.protocol === 'http:' ? [`${address.origin}${address.pathname.replace(/\/+$/, '')}/`] : [];
    } catch {
      return [];
    }
  });
}

/**
 * The uploader's id at the end of a kept link to the uploader, or null. A bucket with a public address answers an upload with
 * a plain link.
 */
export function linkedFileId(url: string | null): string | null {
  if (!url) return null;
  const ours = uploaderAddresses();
  if (ours.length === 0) console.warn('[bot-files] no uploader address is set (UPLOADER_URL): a file kept only as a link is not listed for removal');
  let link: URL;
  try {
    link = new URL(url);
  } catch {
    return null;
  }
  // Both read as addresses, so how the host is written, a usual port or a ".." in the path makes no difference
  if (!ours.some((address) => link.href.startsWith(address))) return null;
  const path = link.pathname;
  const last = path.slice(path.lastIndexOf('/') + 1);
  return UPLOADER_FILE_ID.test(last) ? last : null;
}

/** A host as it is compared: "cdn.test." is cdn.test too. */
const hostOf = (address: string) => new URL(address).hostname.replace(/\.$/, '');

/** The hosts the uploader's links are on, or null when that is not known: its own address is not set, or one that is set does not read as an address. */
function uploaderHosts(): Set<string> | null {
  const set = [process.env.UPLOADER_URL, process.env.S3_CDN_USER_REFS_PUBLIC_URL, process.env.S3_CDN_BOT_GENS_PUBLIC_URL].flatMap((value) => value?.trim() || []);
  if (!process.env.UPLOADER_URL?.trim()) return null;
  try {
    const hosts = set.map(hostOf);
    return hosts.includes('') ? null : new Set(hosts);
  } catch {
    return null;
  }
}

/**
 * Whether a kept link is surely somebody else's, so that it holds no file of ours whatever it ends in. By its host alone: a
 * link to the uploader may be written with http, another port or a doubled slash and still open the file. Where the hosts are
 * not known, or for what does not read as an address, nobody can tell: it holds.
 */
function isElsewhere(url: string, ours: Set<string> | null): boolean {
  if (!ours) return false;
  try {
    return !ours.has(hostOf(url));
  } catch {
    return false;
  }
}

/**
 * The ids a new entry's link would hold a file by: as the uploader's own link reads as an address (linkedFileId), and as the
 * handout reads a kept one (namedAmong), which takes more spellings of the uploader's host. For refusing an entry of a file
 * that is going; what may be listed for removal is linkedFileId's alone. `listed`: the link of a shared list.
 */
export function idsALinkHolds(url: string | null, listed = false): string[] {
  if (!url) return [];
  // As ROW_LINK_ID and LISTED_LINK_ID read it, but not cut: no id is that long, and a cut inside an emoji is no text to Postgres
  const kept = url.split('#')[0].split('?')[0];
  const last = (listed ? kept.replace(/\\/g, '/') : kept).replace(/^[\s\S]*\//, '');
  return [linkedFileId(url), isElsewhere(url, uploaderHosts()) ? null : last].flatMap((id) => (id ? [id] : []));
}

// The last part of a kept link or listed id, as the indexes hold it (migration bot_file_removal_turns): these read exactly as
// there, or every look reads both tables whole
const ROW_LINK_ID = Prisma.sql`left(regexp_replace(split_part(split_part("url", '#', 1), '?', 1), '^.*/', ''), 300)`;
/** A list keeps a link as it was sent, so a backslash (chr 92) is read as the "/" an address takes it for. */
const LISTED_LINK_ID = Prisma.sql`left(regexp_replace(replace(split_part(split_part("link", '#', 1), '?', 1), chr(92), '/'), '^.*/', ''), 300)`;
const LISTED_FILE_ID = Prisma.sql`left(regexp_replace("file_id", '^.*/', ''), 300)`;
// A kept link as far as its host is read (isElsewhere): without query and fragment, so a link kept many times comes back once
const ROW_LINK = Prisma.sql`split_part(split_part("url", '#', 1), '?', 1)`;
const LISTED_LINK = Prisma.sql`split_part(split_part("link", '#', 1), '?', 1)`;

// The same for a file that waits in Deleted files, whose link is kept with the rest of its row
const TRASH_LINK_ID = Prisma.sql`left(regexp_replace(split_part(split_part("row"->>'url', '#', 1), '?', 1), '^.*/', ''), 300)`;
const TRASH_LINK = Prisma.sql`split_part(split_part("row"->>'url', '#', 1), '?', 1)`;

/**
 * Which of these uploader ids a file row names (also one that waits in Deleted files), by its id or at the end of its link, and which a list of what was shared in
 * a nearby chat names, whoever's list it is. A link counts unless it is somebody else's (isElsewhere).
 */
async function namedAmong(tx: Prisma.TransactionClient, ids: string[]): Promise<{ rows: Set<string>; lists: Set<string> }> {
  // UNION: what comes back under the delete lock grows with the links that differ, not with how often each is kept
  const found = await tx.$queryRaw<{ id: string; link: string | null; list: boolean }[]>`
    SELECT "file_id" AS "id", NULL AS "link", false AS "list" FROM "bot_files" WHERE "file_id" IN (${Prisma.join(ids)})
    UNION SELECT ${ROW_LINK_ID}, ${ROW_LINK}, false FROM "bot_files" WHERE ${ROW_LINK_ID} IN (${Prisma.join(ids)})
    UNION SELECT ${LISTED_LINK_ID}, ${LISTED_LINK}, true FROM "nearby_shared_items" WHERE ${LISTED_LINK_ID} IN (${Prisma.join(ids)})
    UNION SELECT ${LISTED_FILE_ID}, NULL, true FROM "nearby_shared_items" WHERE ${LISTED_FILE_ID} IN (${Prisma.join(ids)})
    UNION SELECT "file_id", NULL, false FROM "drive_trash" WHERE "file_id" IN (${Prisma.join(ids)})
    UNION SELECT ${TRASH_LINK_ID}, ${TRASH_LINK}, false FROM "drive_trash" WHERE ${TRASH_LINK_ID} IN (${Prisma.join(ids)})`;
  const ours = uploaderHosts();
  const held = found.filter((one) => one.link === null || !isElsewhere(one.link, ours));
  return { rows: new Set(held.filter((one) => !one.list).map((one) => one.id)), lists: new Set(held.filter((one) => one.list).map((one) => one.id)) };
}

/**
 * A direct chat's row that nobody proved theirs (a file the Brick only sent on) takes nothing with it when it goes, so it is
 * no reason to leave a file unlisted: the listing waits while the row is there (pendingFileRemovals).
 */
const ONLY_POINTS = { chatKind: 'dm', uploadProven: false, source: { not: 'person' } } satisfies Prisma.BotFileWhereInput;

/** Which of these uploader ids a file row's kept link to the uploader ends in, leaving out the rows that only point at it. */
async function linksNaming(tx: Prisma.TransactionClient, ids: string[]): Promise<Set<string>> {
  const named = await tx.$queryRaw<{ id: string; link: string }[]>`
    SELECT DISTINCT ${ROW_LINK_ID} AS "id", ${ROW_LINK} AS "link" FROM "bot_files"
    WHERE ${ROW_LINK_ID} IN (${Prisma.join(ids)}) AND NOT ("chat_kind" = 'dm' AND NOT "upload_proven" AND "source" <> 'person')`;
  const ours = uploaderHosts();
  return new Set(named.filter((one) => !isElsewhere(one.link, ours)).map((one) => one.id));
}

/** Deletes that can queue a stored file take turns, so of two that take the last two rows naming it, the second queues it. */
async function lockStoredDeletes(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('bot-files-delete', 0))`;
}

interface StoredFile {
  botId: string;
  bucket: string;
  fileId: string;
}

/**
 * Lists these stored files for the bot server to take out of the uploader, each only when no other file row that could keep
 * or list it names it (ONLY_POINTS rows do neither, and only make it wait). The uploader removes a file by its id alone, so a
 * row names it in any way: under this or another bucket, or at the end of a link. One a list of what was shared nearby names is listed too and waits there (pendingFileRemovals), so it
 * still leaves once that list is gone. For what goes by itself (a Forget, days up, a refused add).
 */
async function queueUnnamed(tx: Prisma.TransactionClient, files: StoredFile[]): Promise<void> {
  if (files.length === 0) return;
  const ids = files.map((file) => file.fileId);
  const [rows, links] = await Promise.all([tx.botFile.groupBy({ by: ['fileId'], where: { fileId: { in: ids }, NOT: ONLY_POINTS } }), linksNaming(tx, ids)]);
  const inRows = new Set(rows.map((row) => row.fileId));
  // Marked: it waits while a list of what was shared nearby names it, one that does already or one that comes to
  const data = files.filter((file) => !inRows.has(file.fileId) && !links.has(file.fileId)).map((file) => ({ ...file, waitsForLists: true }));
  if (data.length > 0) await tx.botFileRemoval.createMany({ data, skipDuplicates: true });
}

/**
 * The same for a person deleting what they sent, or their Brick being deleted. Each is written down even while a row still
 * names it (two bots in one nearby chat keep the same upload) and waits there until none does (pendingFileRemovals): that
 * row may later go in a way that lists nothing. Lists of what was shared nearby do not keep it.
 */
async function queueSent(tx: Prisma.TransactionClient, files: StoredFile[]): Promise<void> {
  if (files.length === 0) return;
  await tx.botFileRemoval.createMany({ data: files, skipDuplicates: true });
  // One already listed by itself no longer waits for nearby lists once the person asks. In parts: one statement takes only so many values
  for (let from = 0; from < files.length; from += STORED_PART) {
    const named = files.slice(from, from + STORED_PART).map(({ bucket, fileId }) => ({ bucket, fileId }));
    await tx.botFileRemoval.updateMany({ where: { waitsForLists: true, OR: named }, data: { waitsForLists: false } });
  }
}

interface StoredRow {
  botId: string;
  bucket: string | null;
  fileId: string | null;
  url: string | null;
  source: string;
  chatKind: string;
  uploadProven: boolean;
}

const STORED_SELECT = { id: true, botId: true, bucket: true, fileId: true, url: true, source: true, chatKind: true, uploadProven: true } as const;

/**
 * The stored file a row may take with it: its bucket and id, or the id its link ends in. Only one known to be theirs: what a
 * person sent in a direct chat (the bot server uploaded it itself), or a row the bot server marked proven. Anything else is
 * named by somebody's app, or was only sent on, and is never removed.
 */
function storedOf(row: StoredRow): StoredFile | null {
  if (!row.uploadProven && (row.chatKind !== 'dm' || row.source !== 'person')) return null;
  const of = { botId: row.botId };
  if (row.bucket && row.fileId) return { ...of, bucket: row.bucket, fileId: row.fileId };
  const linked = linkedFileId(row.url);
  return linked ? { ...of, bucket: LINK, fileId: linked } : null;
}

/** The rows that have a stored file known to be theirs. */
export const STORED = {
  AND: [{ OR: [{ uploadProven: true }, { chatKind: 'dm', source: 'person' }] }, { OR: [{ bucket: { not: null }, fileId: { not: null } }, { url: { not: null } }] }],
} satisfies Prisma.BotFileWhereInput;
/** Of those, the ones made for a direct chat: the ones that also go when a row is forgotten or its days are up. */
const STORED_IN_DM = { AND: [{ chatKind: 'dm' }, STORED] } satisfies Prisma.BotFileWhereInput;
/** Rows taken in one step: one statement takes only so many ids. */
const STORED_PART = 1000;

/**
 * Deletes the file rows that match. A stored file of a direct chat that is known to be theirs is listed to leave the uploader
 * unless somebody else may still open it; a nearby chat's file stays for the others who were there. Those with such a copy go first, while what
 * else names the file is still there, in parts that each hold or do not.
 */
export async function deleteFileRows(where: Prisma.BotFileWhereInput): Promise<number> {
  let count = 0;
  let part: number;
  do {
    part = await inStoredDeletes((tx) => deleteStoredPart(tx, where));
    count += part;
  } while (part === STORED_PART);
  return count + (await deleteRest(prisma, where));
}

/** The same, all of it inside the caller's `inStoredDeletes`: the files go with the rest of what it does, or nothing does. */
export async function deleteFileRowsIn(tx: Prisma.TransactionClient, where: Prisma.BotFileWhereInput): Promise<void> {
  while ((await deleteStoredPart(tx, where)) === STORED_PART);
  await deleteRest(tx, where);
}

/**
 * One transaction that takes files out, under the lock every file delete shares. `first` takes the locks of one Brick: all
 * waiting on them is over before the shared one is taken, so a wait there holds up no other Brick's. It only takes locks and
 * reads. Everyone takes the two in this order: what holds the shared lock never waits for a Brick's. Rows `work` needs may
 * still be held by something else that touches several (a bot being deleted, files being moved to a saved id): where the two
 * wait on each other and this one is ended, both run again from the start.
 */
export async function inStoredDeletes<T>(
  work: (tx: Prisma.TransactionClient) => Promise<T>,
  { maxWait, first }: { maxWait?: number; first?: (tx: Prisma.TransactionClient) => Promise<unknown> } = {},
): Promise<T> {
  for (let again = 0; ; again++) {
    try {
      return await prisma.$transaction(
        async (tx) => {
          await first?.(tx);
          await lockStoredDeletes(tx);
          return work(tx);
        },
        { timeout: 120_000, ...(maxWait ? { maxWait } : {}) },
      );
    } catch (error) {
      if (again === 2 || !lostDeadlock(error)) throw error;
    }
  }
}

/** The database ended this one as the loser of a deadlock: all of it was undone, so all of it may be done again. */
const lostDeadlock = (error: unknown) =>
  (error as { code?: unknown })?.code === 'P2034' || /40P01|deadlock detected/i.test(JSON.stringify((error as { meta?: unknown })?.meta ?? '') + String((error as { message?: unknown })?.message ?? ''));

/** Takes one part of the matching rows that have a stored copy to list, and says how many that was. */
async function deleteStoredPart(tx: Prisma.TransactionClient, where: Prisma.BotFileWhereInput): Promise<number> {
  const rows = await tx.botFile.findMany({ where: { AND: [where, STORED_IN_DM] }, select: STORED_SELECT, take: STORED_PART });
  if (rows.length === 0) return 0;
  await tx.botFile.deleteMany({ where: { id: { in: rows.map((row) => row.id) } } });
  await queueUnnamed(tx, rows.flatMap((row) => storedOf(row) ?? []));
  return rows.length;
}

/** The other matching rows. Never one with a stored copy, also one that arrived meanwhile: it would go without being listed. */
async function deleteRest(db: Prisma.TransactionClient, where: Prisma.BotFileWhereInput): Promise<number> {
  const { count } = await db.botFile.deleteMany({ where: { AND: [where, { NOT: STORED_IN_DM }] } });
  return count;
}

/** A file cleared from Deleted files: listed to leave the uploader, as when its person deletes what they sent. */
export async function dropTrashedCopy(tx: Prisma.TransactionClient, row: unknown): Promise<void> {
  const file = storedOf(row as StoredRow);
  if (file) await queueSent(tx, [file]);
}

/** A stored copy made for a direct chat that was refused a row: listed to leave the uploader unless somebody else may open it. */
export async function dropRefusedCopy(row: StoredRow): Promise<void> {
  // A file of a nearby chat stays for the others who were there, as when its row is forgotten
  if (row.chatKind !== 'dm') return;
  const file = storedOf(row);
  if (!file) return;
  await inStoredDeletes((tx) => queueUnnamed(tx, [file]));
}

/**
 * A file somebody sent a Brick that was purged before the file got a row: the purge could not list it, so it is listed here
 * as the purge lists the others. What the Brick made stays.
 */
export async function dropCopyForPurged(row: StoredRow): Promise<void> {
  if (row.source !== 'person') return;
  const file = storedOf(row);
  if (!file || (await prisma.brickPurge.count({ where: { botId: row.botId } })) === 0) return;
  await inStoredDeletes((tx) => queueSent(tx, [file]));
}

/**
 * The stored files people sent a Brick that is being purged, in any chat: read before the Brick goes, and listed once its
 * rows are gone. What the Brick made stays. The lock is taken first, so this never waits on a delete that waits on it.
 */
export async function sentCopiesOf(tx: Prisma.TransactionClient, botId: string): Promise<() => Promise<void>> {
  // The turn with the deletes before anything is read: a file being put back from Deleted files is then in one place or the other,
  // never missed by both reads
  await lockStoredDeletes(tx);
  const rows = await tx.botFile.findMany({ where: { AND: [{ botId, source: 'person' }, STORED] }, select: STORED_SELECT });
  // And the ones they deleted that still wait in their Deleted files: those entries go with the Brick
  const trashed = await tx.driveTrash.findMany({ where: { botId }, select: { row: true } });
  const waiting = trashed.map((entry) => entry.row as unknown as StoredRow).filter((row) => row.source === 'person');
  const files = [...rows, ...waiting].flatMap((row) => storedOf({ ...row, botId }) ?? []);
  return () => queueSent(tx, files);
}

/**
 * Deletes the file rows of an account being erased (`theirs` picks them, Orbit #509) and lists their stored files. With
 * `everything` (they chose to erase what they sent), each file they sent goes wherever they sent it, as when they delete it
 * themselves: it waits while another row still names it, and lists of what was shared nearby do not keep it. Otherwise only a
 * file nobody but they ever saw goes: one of a direct chat that no other row and no nearby list names. A file a Brick made for
 * them goes only that way, whichever they chose. Call it inside `inStoredDeletes`.
 */
export async function deleteErasedFileRows(tx: Prisma.TransactionClient, theirs: Prisma.BotFileWhereInput, everything: boolean): Promise<void> {
  const rows = await tx.botFile.findMany({ where: { AND: [theirs, STORED] }, select: STORED_SELECT });
  const sent: StoredFile[] = [];
  const own: StoredFile[] = [];
  for (const row of rows) {
    const file = storedOf(row);
    if (!file) continue;
    if (everything && row.source === 'person') sent.push(file);
    else if (row.chatKind === 'dm') own.push(file);
  }
  // Before their rows go: one of theirs in a nearby chat was seen by the others there too
  const nearby = await namedNearby(tx, own.map((file) => file.fileId));
  await tx.botFile.deleteMany({ where: theirs });
  await queueSent(tx, sent);
  // With their rows gone, what still names one is somebody else's
  const alone: StoredFile[] = [];
  for (let from = 0; from < own.length; from += STORED_PART) {
    const part = own.slice(from, from + STORED_PART);
    const named = await namedAmong(tx, part.map((file) => file.fileId));
    alone.push(...part.filter((file) => !nearby.has(file.fileId) && !named.rows.has(file.fileId) && !named.lists.has(file.fileId)));
  }
  await queueUnnamed(tx, alone);
}

/** Which of these uploader ids a row of a nearby chat names, whichever bot's it is: by its id or at the end of its link. */
async function namedNearby(tx: Prisma.TransactionClient, ids: string[]): Promise<Set<string>> {
  const ours = uploaderHosts();
  const named = new Set<string>();
  for (let from = 0; from < ids.length; from += STORED_PART) {
    const part = Prisma.join(ids.slice(from, from + STORED_PART));
    const found = await tx.$queryRaw<{ id: string; link: string | null }[]>`
      SELECT "file_id" AS "id", NULL AS "link" FROM "bot_files" WHERE "file_id" IN (${part}) AND "chat_kind" <> 'dm'
      UNION SELECT ${ROW_LINK_ID}, ${ROW_LINK} FROM "bot_files" WHERE ${ROW_LINK_ID} IN (${part}) AND "chat_kind" <> 'dm'`;
    for (const one of found) if (one.link === null || !isElsewhere(one.link, ours)) named.add(one.id);
  }
  return named;
}

/** How long a list of what was shared nearby can hold back the stored file of a deleted room bot: the usual month to carry out an erasure. */
export const LISTS_HOLD_DAYS = 30;

/**
 * The stored files people sent these bots in direct chats, for a delete of the bots themselves: read before the bots go, and
 * listed once their rows are gone. What a bot made stays, and so does a file any bot still has from a nearby chat, one of
 * these or another, for the others who were there.
 * Nobody who sent them asked, so they also wait while a list of what was shared nearby names them, for LISTS_HOLD_DAYS at
 * most. Each is written down even while a row still names it: that row may later go in a way that lists nothing.
 * Call it inside `inStoredDeletes`, before any of the bots' rows go.
 */
export async function copiesSentTo(tx: Prisma.TransactionClient, botIds: string[]): Promise<() => Promise<void>> {
  const rows = await tx.botFile.findMany({ where: { AND: [{ botId: { in: botIds }, source: 'person' }, STORED_IN_DM] }, select: STORED_SELECT });
  const sent = rows.flatMap((row) => storedOf(row) ?? []);
  const nearby = await namedNearby(tx, sent.map((file) => file.fileId));
  const files = sent.filter((file) => !nearby.has(file.fileId));
  return async () => {
    if (files.length === 0) return;
    const listsHoldUntil = new Date(Date.now() + LISTS_HOLD_DAYS * 86_400_000);
    // One already listed by itself keeps its place, and gets the same end unless it has an earlier one. Before the others are
    // written, so there is little to change; by bucket and in parts, which is what the table's index reads
    for (const bucket of new Set(files.map((file) => file.bucket))) {
      const ids = files.filter((file) => file.bucket === bucket).map((file) => file.fileId);
      for (let from = 0; from < ids.length; from += STORED_PART) {
        await tx.botFileRemoval.updateMany({
          where: { bucket, fileId: { in: ids.slice(from, from + STORED_PART) }, waitsForLists: true, OR: [{ listsHoldUntil: null }, { listsHoldUntil: { gt: listsHoldUntil } }] },
          data: { listsHoldUntil },
        });
      }
    }
    await tx.botFileRemoval.createMany({ data: files.map((file) => ({ ...file, waitsForLists: true, listsHoldUntil })), skipDuplicates: true });
  };
}

export interface FileRemoval {
  id: string;
  bucket: string;
  fileId: string;
}

/** The most waiting removals one handout looks at: what it does while deletes and adds wait stays this small, whatever waits. */
const LOOKED_AT = 500;

/**
 * What the bot server still has to take out of the uploader. Each is marked as handed out here, under the same turn as the
 * deletes: a reference that got in first keeps the copy, and after this none is taken (goingCopies). One the bot server has
 * confirmed stays marked for good, so a link somebody saved is never taken again. One whose stored file a file row still
 * names, by its id or at the end of its link, waits: however that last row goes, the file is handed out then. One that was
 * listed by itself (a Forget, days up, a refused add) also waits while a list of what was shared nearby names it. A link
 * holds a file only when it may be the uploader's (isElsewhere).
 *
 * One handout looks at those that have waited longest for a turn. What it hands out goes to the back, and so does what still
 * waits when there is more than one handout looks at, so neither stands in front of what can go.
 *
 * The older table holds what the release before listed. It is handed out as that release does, at once, and nothing is added
 * to it: that release hands out every row of it, also while an old and a new server run side by side or after going back.
 */
export async function pendingFileRemovals(botId?: string, take = 100): Promise<FileRemoval[]> {
  const of = botId ? { botId } : {};
  // Nothing waits: the deletes and the adds are not made to
  const [queued, older] = await Promise.all([
    prisma.botFileRemoval.findFirst({ where: { ...of, removedAt: null }, select: { id: true } }),
    prisma.botFileRemovalEarlier.findFirst({ where: of, select: { id: true } }),
  ]);
  if (!queued && !older) return [];
  return prisma.$transaction(
    async (tx) => {
      await lockStoredDeletes(tx);
      const asked: FileRemoval[] = await tx.botFileRemovalEarlier.findMany({ where: of, select: { id: true, bucket: true, fileId: true }, orderBy: { createdAt: 'asc' }, take });
      const waiting = await tx.botFileRemoval.findMany({
        where: { ...of, removedAt: null },
        select: { id: true, bucket: true, fileId: true, waitsForLists: true, listsHoldUntil: true },
        orderBy: [{ turnAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        take: LOOKED_AT,
      });
      if (waiting.length === 0) return asked;
      const named = await namedAmong(tx, waiting.map((one) => one.fileId));
      const looked: string[] = [];
      const handed: string[] = [];
      const now = new Date();
      for (const { id, bucket, fileId, waitsForLists, listsHoldUntil } of waiting) {
        const listed = waitsForLists && named.lists.has(fileId) && !(listsHoldUntil && listsHoldUntil <= now);
        const waits = named.rows.has(fileId) || listed;
        // One that can go and has no room here keeps its place for the next handout
        if (!waits && asked.length >= take) continue;
        // One that waits goes to the back only when there are more to look at: with all of them seen each time, nothing is written
        if (!waits || waiting.length === LOOKED_AT) looked.push(id);
        if (waits) continue;
        asked.push({ id, bucket, fileId });
        handed.push(id);
      }
      await tx.botFileRemoval.updateMany({ where: { id: { in: looked } }, data: { turnAt: new Date() } });
      await tx.botFileRemoval.updateMany({ where: { id: { in: handed }, handedAt: null }, data: { handedAt: new Date() } });
      return asked;
    },
    { timeout: 120_000 },
  );
}

/**
 * Which of these uploader ids are on their way out of the uploader, or gone: nothing may come to name one. Asked inside the
 * transaction that adds the reference, which it holds against a handout until it ends; references do not wait for each other.
 * The older table is handed out at once, so anything it lists is on its way.
 */
export async function goingCopies(tx: Prisma.TransactionClient, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended('bot-files-delete', 0))`;
  const going = await tx.$queryRaw<{ id: string }[]>`
    SELECT "file_id" AS "id" FROM "bot_file_removal_queue" WHERE "file_id" IN (${Prisma.join(ids)}) AND ("handed_at" IS NOT NULL OR "removed_at" IS NOT NULL)
    UNION SELECT "file_id" FROM "bot_file_removals" WHERE "file_id" IN (${Prisma.join(ids)})`;
  return new Set(going.map((row) => row.id));
}

/** The bot server confirms it removed these (or that they were gone already). Unknown ids are ignored. */
export async function confirmFileRemovals(ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const where = { id: { in: ids } };
  return prisma.$transaction(async (tx) => {
    const removedAt = new Date();
    const listed = await tx.botFileRemoval.updateMany({ where: { ...where, removedAt: null }, data: { removedAt } });
    // One the older table listed leaves its mark with the others: it is as gone as they are
    const earlier = await tx.botFileRemovalEarlier.findMany({ where, select: { botId: true, bucket: true, fileId: true } });
    if (earlier.length > 0) {
      await tx.botFileRemoval.createMany({ data: earlier.map((row) => ({ ...row, removedAt })), skipDuplicates: true });
      await tx.botFileRemoval.updateMany({ where: { removedAt: null, OR: earlier.map(({ bucket, fileId }) => ({ bucket, fileId })) }, data: { removedAt } });
    }
    const dropped = await tx.botFileRemovalEarlier.deleteMany({ where });
    return listed.count + dropped.count;
  });
}
