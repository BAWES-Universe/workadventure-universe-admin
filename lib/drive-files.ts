import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getServerLimits } from '@/lib/bot-limits';
import { audienceOf, cleanSearch, likeLiteral, pageSizeOf, type FileAudience } from '@/lib/brick-files';
import type { DriveStore } from '@/lib/drive';

/**
 * The Drive's one list of files (new Drive, slice 1): what the person sent their Bricks, what those Bricks made, and the
 * results their computers kept, in one order, across every Brick. Only the person's own, by their user id, and reading it
 * never reaches a computer.
 *
 * Which files count is the same rule as the Drive's total (lib/drive-usage): chat files of the person's own live Bricks
 * that are not expired, are inside the days files stay findable and have somewhere to open them; and every result they
 * own, also one whose Brick is gone. Artifacts are not files and have their own list.
 */

export const FILE_TYPES = ['documents', 'pictures', 'sheets', 'videos', 'audio', 'code', 'zip', 'other'] as const;
export type FileType = (typeof FILE_TYPES)[number];
export const FILE_FROM = ['sent', 'made'] as const;
export const FILE_SORTS = ['newest', 'name', 'size'] as const;
export type FileSort = (typeof FILE_SORTS)[number];

export interface DriveListQuery {
  botId?: string | null;
  type?: FileType | null;
  /** `sent`: by the person. `made`: by their Bricks, computer results too. */
  from?: (typeof FILE_FROM)[number] | null;
  /** `today`, `7d`, `30d` or a month `YYYY-MM`, all in `timeZone`. */
  date?: string | null;
  /** The person's IANA time zone, for `date` and `months`. */
  timeZone?: string | null;
  sort?: FileSort | null;
  search?: string | null;
  cursor?: string | null;
  limit?: number | null;
}

export interface DriveListFile {
  type: 'file';
  id: string;
  botId: string;
  name: string;
  fileType: FileType;
  sizeBytes: number | null;
  at: string;
  from: 'you' | 'brick';
  /**
   * `computer`: a result a computer (or a code job) kept. It has no `store`: it is opened at
   * /api/bricks/results/:id with the person's sign-in.
   */
  source: 'chat' | 'computer';
  audience: FileAudience;
  fromEncryptedChat: boolean;
  store?: DriveStore;
}

export interface DriveList {
  files: DriveListFile[];
  /** How many files match what was asked, on every page. */
  total: number;
  nextCursor: string | null;
  /** Older files match too but are past the days files stay findable, so the list does not say it is everything. */
  olderHidden: boolean;
  /** The next three are answered with the first page only (no `cursor`). */
  /** Every file in the Drive, whatever is filtered ("61 of 117 files"). */
  all?: number;
  /** How many of each type match the other filters; types with none are left out. */
  types?: Partial<Record<FileType, number>>;
  /** The months (`YYYY-MM`, newest first) that have files under the other filters. */
  months?: string[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

const EXTENSIONS: Record<Exclude<FileType, 'other'>, string[]> = {
  pictures: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'heic', 'heif', 'avif', 'tif', 'tiff', 'ico'],
  videos: ['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v'],
  audio: ['mp3', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'flac', 'aac'],
  sheets: ['xls', 'xlsx', 'xlsm', 'csv', 'tsv', 'ods', 'numbers'],
  documents: ['pdf', 'doc', 'docx', 'odt', 'rtf', 'txt', 'md', 'markdown', 'ppt', 'pptx', 'odp', 'pages', 'key', 'epub'],
  code: ['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'cc', 'cs', 'php', 'swift', 'sh', 'bash', 'ps1', 'sql', 'html', 'htm', 'css', 'scss', 'json', 'yaml', 'yml', 'toml', 'xml', 'ini', 'svelte', 'vue', 'lua', 'ipynb'],
  zip: ['zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar'],
};

const ofExtension = (type: keyof typeof EXTENSIONS) => Prisma.sql`ext IN (${Prisma.join(EXTENSIONS[type])})`;

/**
 * The type of a file. What the chat or the computer knows it to be (a picture, a video, a sound) comes first, as a voice
 * note is often a .webm; then its name's ending; then "a document" as the chat called it.
 */
const typeSql = () => Prisma.sql`CASE
  WHEN kind = 'image' THEN 'pictures'
  WHEN kind = 'video' THEN 'videos'
  WHEN kind = 'audio' THEN 'audio'
  WHEN ${ofExtension('pictures')} THEN 'pictures'
  WHEN ${ofExtension('videos')} THEN 'videos'
  WHEN ${ofExtension('audio')} THEN 'audio'
  WHEN ${ofExtension('sheets')} THEN 'sheets'
  WHEN ${ofExtension('documents')} THEN 'documents'
  WHEN ${ofExtension('code')} THEN 'code'
  WHEN ${ofExtension('zip')} THEN 'zip'
  WHEN kind = 'document' THEN 'documents'
  ELSE 'other'
END`;

/** A moment as the database's UTC timestamp, whatever time zone the session or the server is in. */
const utc = (at: Date) => Prisma.sql`(${at.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;

/** Every file of the person's Drive, typed. `older`: past the days files stay findable (chat files only). */
function itemsSql(userId: string, since: Date | null, now: Date): Prisma.Sql {
  return Prisma.sql`
    WITH items AS (
      SELECT f.id, CASE WHEN f.source = 'person' THEN 'sent' ELSE 'made' END AS origin, 'chat' AS source,
             f.bot_id, f.name::text AS name, f.size_bytes::bigint AS size_bytes, f.created_at AS at, f.kind::text AS kind,
             f.bucket::text AS bucket, f.file_id::text AS file_id, f.url::text AS url, f.chat_kind::text AS chat_kind,
             f.seen_by, f.from_encrypted_chat,
             ${since ? Prisma.sql`f.created_at < ${utc(since)}` : Prisma.sql`false`} AS older
      FROM bot_files f
      WHERE f.owner_id = ${userId} AND f.source IN ('bot', 'person')
        -- Only on their own Bricks: what they sent someone else's Brick is not in their Drive
        AND f.bot_id IN (SELECT id FROM bots WHERE owner_id = ${userId} AND room_id IS NULL AND deleted_at IS NULL)
        AND (f.expires_at IS NULL OR f.expires_at > ${utc(now)})
        AND ((COALESCE(f.bucket, '') <> '' AND COALESCE(f.file_id, '') <> '') OR COALESCE(f.url, '') <> '')
      UNION ALL
      SELECT COALESCE(j.id, r.id), 'made', 'computer',
             r.maker_bot_id, COALESCE(j.name, r.name)::text, r.size_bytes::bigint, COALESCE(j.created_at, r.created_at),
             CASE WHEN r.content_type LIKE 'image/%' THEN 'image' WHEN r.content_type LIKE 'video/%' THEN 'video' WHEN r.content_type LIKE 'audio/%' THEN 'audio' ELSE '' END,
             NULL, NULL, NULL, 'dm', ARRAY[]::text[], false, false
      FROM owned_results r
      LEFT JOIN computer_job_files j ON j.result_id = r.id AND j.owner_id = r.owner_id
      WHERE r.owner_id = ${userId}
    ), typed AS (
      SELECT items.*, ${typeSql()} AS file_type
      FROM (SELECT items.*, lower(substring(name from '\\.([A-Za-z0-9]{1,8})$')) AS ext FROM items) items
    )`;
}

/** A time zone by its IANA name, or null. Offsets like "+03:00" are refused: the database reads their sign the other way round. */
export function timeZoneOf(value: string | null | undefined): string | null {
  if (!value) return 'UTC';
  if (value.length > 64 || !/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/.test(value)) return null;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone ? value : null;
  } catch {
    return null;
  }
}

export const isFileDate = (value: string): boolean => value === 'today' || value === '7d' || value === '30d' || /^\d{4}-(0[1-9]|1[0-2])$/.test(value);

/** `at` on the person's own clock. */
const localAt = (timeZone: string) => Prisma.sql`((at AT TIME ZONE 'UTC') AT TIME ZONE ${timeZone})`;

function dateSql(date: string, timeZone: string, now: Date): Prisma.Sql {
  if (date.includes('-')) return Prisma.sql`to_char(${localAt(timeZone)}, 'YYYY-MM') = ${date}`;
  const back = date === 'today' ? 0 : date === '7d' ? 6 : 29;
  return Prisma.sql`${localAt(timeZone)} >= date_trunc('day', ${now.toISOString()}::timestamptz AT TIME ZONE ${timeZone}) - make_interval(days => ${back}::int)`;
}

type Place = { sort: FileSort; key: string; id: string };

const encodeCursor = (place: Place): string => Buffer.from(JSON.stringify([place.sort, place.key, place.id])).toString('base64url');

/** The place a cursor names in a list of this order, or null when this list did not give it out. */
function decodeCursor(cursor: string, sort: FileSort): Place | null {
  if (!/^[A-Za-z0-9_-]{1,2000}$/.test(cursor)) return null;
  let parts: unknown;
  try {
    parts = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!Array.isArray(parts) || parts.length !== 3) return null;
  const [of, key, id] = parts as unknown[];
  if (of !== sort || typeof key !== 'string' || typeof id !== 'string' || !id || id.length > 100) return null;
  if (key.includes('\u0000') || id.includes('\u0000')) return null;
  if (sort === 'newest' && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(key)) return null;
  if (sort === 'newest' && Number.isNaN(Date.parse(key))) return null;
  if (sort === 'size' && !/^-?\d{1,15}$/.test(key)) return null;
  return { sort, key, id };
}

// Each order ends on the id, so two files of one moment, name or size are never repeated or skipped between pages
const ORDERS: Record<FileSort, { key: Prisma.Sql; order: Prisma.Sql; after: (place: Place) => Prisma.Sql }> = {
  newest: {
    key: Prisma.sql`to_char(at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
    order: Prisma.sql`at DESC, id DESC`,
    after: (place) => Prisma.sql`(at, id) < (${utc(new Date(place.key))}, ${place.id})`,
  },
  name: {
    key: Prisma.sql`lower(name)`,
    order: Prisma.sql`lower(name) ASC, id ASC`,
    after: (place) => Prisma.sql`(lower(name), id) > (${place.key}, ${place.id})`,
  },
  size: {
    key: Prisma.sql`COALESCE(size_bytes, -1)::text`,
    order: Prisma.sql`COALESCE(size_bytes, -1) DESC, id DESC`,
    after: (place) => Prisma.sql`(COALESCE(size_bytes, -1), id) < (${place.key}::bigint, ${place.id})`,
  },
};

type Row = {
  id: string;
  origin: 'sent' | 'made';
  source: 'chat' | 'computer';
  bot_id: string;
  name: string;
  size_bytes: bigint | null;
  at_iso: string;
  file_type: FileType;
  bucket: string | null;
  file_id: string | null;
  url: string | null;
  chat_kind: string;
  seen_by: string[];
  from_encrypted_chat: boolean;
  sort_key: string;
};

function viewOf(row: Row): DriveListFile {
  const store: DriveStore | undefined = row.source === 'computer' ? undefined : row.bucket && row.file_id ? { bucket: row.bucket, fileId: row.file_id } : { url: row.url as string };
  return {
    type: 'file',
    id: row.id,
    botId: row.bot_id,
    name: row.name,
    fileType: row.file_type,
    sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
    at: row.at_iso,
    from: row.origin === 'sent' ? 'you' : 'brick',
    source: row.source,
    audience: audienceOf({ chatKind: row.chat_kind, seenBy: row.seen_by }),
    fromEncryptedChat: row.from_encrypted_chat,
    ...(store ? { store } : {}),
  };
}

const all = (conditions: (Prisma.Sql | null)[]): Prisma.Sql => {
  const given = conditions.filter((one): one is Prisma.Sql => one !== null);
  return given.length ? Prisma.join(given, ' AND ') : Prisma.sql`true`;
};

/**
 * One page of the person's files, at most 50. Null when something asked for is not understood (a type, a date, a time
 * zone, or a cursor this list did not give out).
 */
export async function listDriveFiles(userId: string, query: DriveListQuery = {}, now: Date = new Date()): Promise<DriveList | null> {
  const sort = query.sort ?? 'newest';
  const timeZone = timeZoneOf(query.timeZone);
  if (!FILE_SORTS.includes(sort) || !timeZone) return null;
  if (query.type && !FILE_TYPES.includes(query.type)) return null;
  if (query.from && !FILE_FROM.includes(query.from)) return null;
  if (query.date && !isFileDate(query.date)) return null;
  const after = query.cursor ? decodeCursor(query.cursor, sort) : null;
  if (query.cursor && !after) return null;

  const { findable } = (await getServerLimits()).files;
  const items = itemsSql(userId, findable > 0 ? new Date(now.getTime() - findable * DAY_MS) : null, now);
  const words = cleanSearch(query.search);
  const botId = query.botId?.replace(/\u0000/g, '');
  const which = [
    botId ? Prisma.sql`bot_id = ${botId}` : null,
    query.from ? Prisma.sql`origin = ${query.from}` : null,
    words ? Prisma.sql`name ILIKE ${`%${likeLiteral(words)}%`}` : null,
  ];
  const dated = query.date ? dateSql(query.date, timeZone, now) : null;
  const typed = query.type ? Prisma.sql`file_type = ${query.type}` : null;
  const matching = all([Prisma.sql`NOT older`, ...which, dated, typed]);
  const order = ORDERS[sort];
  const take = pageSizeOf(query.limit);

  const [rows, counted] = await Promise.all([
    prisma.$queryRaw<Row[]>`${items}
      SELECT id, origin, source, bot_id, name, size_bytes, to_char(at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at_iso, file_type,
             bucket, file_id, url, chat_kind, seen_by, from_encrypted_chat, ${order.key} AS sort_key
      FROM typed
      WHERE ${all([matching, after ? order.after(after) : null])}
      ORDER BY ${order.order}
      LIMIT ${take + 1}`,
    prisma.$queryRaw<{ total: bigint; hidden: boolean }[]>`${items}
      SELECT COUNT(*) FILTER (WHERE ${matching}) AS total,
             COALESCE(bool_or(older AND ${all([...which, dated, typed])}), false) AS hidden
      FROM typed`,
  ]);
  const shown = rows.slice(0, take);
  const last = shown[shown.length - 1];
  const page: DriveList = {
    files: shown.map(viewOf),
    total: Number(counted[0]?.total ?? 0),
    nextCursor: rows.length > take && last ? encodeCursor({ sort, key: last.sort_key, id: last.id }) : null,
    olderHidden: counted[0]?.hidden === true,
  };
  if (after) return page;

  const [every, types, months] = await Promise.all([
    prisma.$queryRaw<{ total: bigint }[]>`${items} SELECT COUNT(*) AS total FROM typed WHERE NOT older`,
    prisma.$queryRaw<{ file_type: FileType; total: bigint }[]>`${items}
      SELECT file_type, COUNT(*) AS total FROM typed WHERE ${all([Prisma.sql`NOT older`, ...which, dated])} GROUP BY file_type`,
    prisma.$queryRaw<{ month: string }[]>`${items}
      SELECT DISTINCT to_char(${localAt(timeZone)}, 'YYYY-MM') AS month FROM typed WHERE ${all([Prisma.sql`NOT older`, ...which, typed])} ORDER BY month DESC`,
  ]);
  return {
    ...page,
    all: Number(every[0]?.total ?? 0),
    types: Object.fromEntries(types.map((row) => [row.file_type, Number(row.total)])),
    months: months.map((row) => row.month),
  };
}
