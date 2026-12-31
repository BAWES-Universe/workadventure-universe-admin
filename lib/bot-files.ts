import { purgeOldTrash } from '@/lib/drive-trash';
import { driveRoomCheck } from '@/lib/drive-room';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { purgedUnderLock } from '@/lib/brick-purge-lock';
import { checkBotAccess } from '@/lib/bot-access';
import { loadBotPrivacy, takeForgets } from '@/lib/bot-privacy';
import { findUserByIdentifier } from '@/lib/user-identifier';
import { deleteFileRows, dropCopyForPurged, dropRefusedCopy, goingCopies, idsALinkHolds, UPLOADER_FILE_ID } from '@/lib/brick-files';
import { storedPlayerId } from '@/lib/player-id';
import { LONE_SURROGATE, cleanLine, clipText, type ChatKind } from '@/lib/artifacts';
import { FILE_LIMITS_RECOMMENDED, type FileLimits } from '@/lib/bot-limit-values';
import { reportFailure } from '@/lib/report-failure';

/**
 * Files in bot chats (game #1508): what a person sent a bot and what a bot sent them, kept so the bot can find, read and
 * send them again later instead of forgetting them once the message has passed. The bot server adds a file after a
 * reply, keeps its text in the background, and asks for one by its short id (f12). Artifacts are not copied here: the
 * bot finds them in their own tables.
 *
 * Who may use a file: the person it belongs to, from any chat with this bot; anyone else only while they are in the
 * chat it came in. A guest's file has no owner, so it is only for that chat, and it goes after the super admin's guest
 * days (one by default). Bot B never sees a file sent to bot A. Orbit logs no file names or text, and every answer
 * carries the bot's hidden flag so the bot server keeps them out of PostHog and Sentry when the bot's chats are hidden.
 */

export const FILE_KINDS = ['image', 'audio', 'video', 'document', 'other'] as const;
export type FileKind = (typeof FILE_KINDS)[number];

/** Who added it: the person sent it, or the bot sent it to them. */
export const FILE_SOURCES = ['person', 'bot'] as const;
export type FileSource = (typeof FILE_SOURCES)[number];

/** How much text is kept, how long files can be found, and how long a guest's stay: the super admin's "Files in chats". */
export { FILE_LIMITS_RECOMMENDED, type FileLimits };

/** The text is kept in parts this long, so search points at a part and a long file is never read whole. */
export const TEXT_PART_CHARS = 10_000;

/**
 * The bot server sends a long text in pieces of at most this many characters, so one request stays a few MB whatever
 * "Text kept from a file" is set to. It is the size of one request, not of what is kept: any number of pieces add up
 * to the setting.
 */
export const TEXT_PIECE_CHARS = 1_000_000;

export const MAX_FILE_NAME_LENGTH = 255;
export const MAX_FILE_LINE_LENGTH = 300;
export const MAX_TOOL_NAME_LENGTH = 100;
/**
 * Search matches the words of this much of a made file's prompt, with its name and line: Postgres can't hold the words
 * of a much longer text in one index entry (1 MB), and the insert would fail. The whole prompt is still kept and read
 * back; only words past this are not searched. The same number is in the migration's index and the search SQL.
 */
export const PROMPT_SEARCH_CHARS = 20_000;

/** What the uploader names a stored file: a UUID, with its extension kept (uploader MimeType.ts, up to 16 characters). */
const BUCKET_NAME = /^[a-z0-9][a-z0-9._-]{0,254}$/i;
/** Query parameters of a signed link. Such a link expires, so it is never kept. */
const SIGNED_LINK_PARAMS = ['x-amz-signature', 'x-amz-credential', 'x-goog-signature', 'signature', 'sig', 'expires', 'se'];
const SHORT_ID = /^f([1-9]\d{0,8})$/i;

export class BotFileError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message?: string,
  ) {
    super(message ?? code);
  }
}

const notFound = () => new BotFileError('not_found', 404, 'No such file.');

/** A person as the bot server names them. A guest has no account: nothing is kept for them past the guest days. */
export interface Person {
  signedIn: boolean;
  identifier?: string | null;
  name?: string | null;
}

export interface Chat {
  kind: ChatKind;
  ref: string;
}

/** Where a file can be opened again: a chat bucket and the uploader's id, or a link that lasts. */
export type FileStore = { bucket: string; fileId: string } | { url: string };

export interface BotCall {
  botId: string;
  person: Person;
  chat: Chat;
}

export interface Context {
  now: Date;
  limits?: FileLimits;
}

export const defaultContext = (): Context => ({ now: new Date() });
export const limitsOf = (ctx: Context): FileLimits => ctx.limits ?? FILE_LIMITS_RECOMMENDED;
export const DAY_MS = 24 * 60 * 60 * 1000;

export interface Who {
  /** Their Orbit account; null for a guest. */
  userId: string | null;
  /** The id the bot server named them by. */
  personRef: string | null;
}

export async function resolvePerson(person: Person): Promise<Who> {
  const identifier = person.identifier?.trim() || null;
  const user = person.signedIn && identifier ? await findUserByIdentifier(identifier) : null;
  return { userId: user && !user.isGuest ? user.id : null, personRef: identifier ? storedPlayerId(identifier) : null };
}

/**
 * Files the release before #505 kept under their email while this one was going out move to the saved id, so they are
 * still theirs to open and are dropped with a Forget. A failure only leaves them to the next call, and so does a row somebody
 * else holds: this never waits, or it and a Forget of several rows could wait on each other.
 */
async function adoptEarlierFiles(botId: string, identifier: string | null | undefined, personRef: string | null): Promise<void> {
  const sentAs = identifier?.trim();
  if (!sentAs || !personRef || sentAs === personRef) return;
  try {
    await prisma.$executeRaw`UPDATE "bot_files" SET "person_ref" = CASE WHEN "person_ref" = ${sentAs} THEN ${personRef} ELSE "person_ref" END, "seen_by" = array_replace("seen_by", ${sentAs}, ${personRef}) WHERE "id" IN (SELECT "id" FROM "bot_files" WHERE "bot_id" = ${botId} AND ("person_ref" = ${sentAs} OR ${sentAs} = ANY("seen_by")) FOR UPDATE SKIP LOCKED)`;
  } catch (error) {
    console.error('Error moving earlier files to the saved id:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/bot-files', 'Error moving earlier files to the saved id', error);
  }
}

/** The same gate as artifacts: the bot exists, the person may use it this way, and the bot's chat telemetry switch. */
export async function passBotGate(call: BotCall): Promise<{ hidden: boolean }> {
  const identifier = call.person.identifier?.trim();
  const access = await checkBotAccess({
    botId: call.botId,
    action: call.chat.kind === 'dm' ? 'dm' : 'chat',
    person: { signedIn: call.person.signedIn, identifier: call.person.identifier },
  });
  if (!access) throw new BotFileError('bot_not_found', 404, 'No such Brick.');
  if (!access.allowed) throw new BotFileError('not_allowed', 403, access.reason ?? 'This person cannot use this Brick.');
  // Only for someone let in: nothing of theirs is written for a request that is refused
  await adoptEarlierFiles(call.botId, identifier, identifier ? storedPlayerId(identifier) : null);
  const privacy = await loadBotPrivacy(call.botId);
  return { hidden: privacy?.hidden === true };
}

/**
 * Files are added after the reply, so a Forget pressed while a reply runs would see its file written back a moment
 * later. While a Forget names this person (or everyone) and the bot server has not yet reported it dropped them, as for
 * the memory save (#495), nothing is kept for them: the bot server hears 409 `forgotten` and lets it go quietly.
 */
async function isForgotten(botId: string, who: Who, db: Prisma.TransactionClient = prisma): Promise<boolean> {
  const forgetting = await takeForgets(botId, db);
  return forgetting.everyone || (who.personRef !== null && forgetting.userUuids.has(who.personRef));
}

const forgotten = () => new BotFileError('forgotten', 409, 'The Brick was asked to forget this person.');
/** The stored copy is already being taken out of the uploader: a row naming it would open nothing. */
const gone = () => new BotFileError('gone', 410, 'That file was already deleted.');

export function shortIdOf(number: number): string {
  return `f${number}`;
}

/** The number in a short id ("f12" or "F12"), or null for anything else. */
export function numberOfShortId(ref: string): number | null {
  const match = SHORT_ID.exec(ref.trim());
  return match ? Number(match[1]) : null;
}

/** The store as given, checked: an uploader id in a bucket, or a link that is not signed. */
export function checkStore(store: FileStore): FileStore {
  if ('url' in store) {
    let link: URL;
    try {
      link = new URL(store.url);
    } catch {
      throw new BotFileError('invalid_link', 422, 'Not a link.');
    }
    if (link.protocol !== 'https:' && link.protocol !== 'http:') throw new BotFileError('invalid_link', 422, 'Not a web link.');
    if (link.username || link.password) throw new BotFileError('invalid_link', 422, 'A link may not carry a sign-in.');
    const params = [...link.searchParams.keys()].map((key) => key.toLowerCase());
    if (params.some((key) => SIGNED_LINK_PARAMS.includes(key))) {
      throw new BotFileError('signed_link', 422, 'A signed link expires. Send the bucket and the file id instead.');
    }
    // Written out, a link can be longer than it was sent (its letters percent-encoded), and its column takes 2,048
    const url = link.toString();
    if (url.length > 2048) throw new BotFileError('invalid_link', 422, 'A link may be up to 2,048 characters.');
    return { url };
  }
  if (!BUCKET_NAME.test(store.bucket) || !UPLOADER_FILE_ID.test(store.fileId)) {
    throw new BotFileError('invalid_store', 422, 'Not an uploader file.');
  }
  return { bucket: store.bucket, fileId: store.fileId };
}

export interface FileRow {
  id: string;
  botId: string;
  number: number;
  ownerId: string | null;
  personRef: string | null;
  source: string;
  kind: string;
  name: string;
  mimeType: string | null;
  sizeBytes: number | null;
  bucket: string | null;
  fileId: string | null;
  url: string | null;
  line: string | null;
  madeWith: string | null;
  madePrompt: string | null;
  lengthSeconds: number | null;
  pages: number | null;
  chatKind: string;
  chatRef: string;
  /** Everyone who was in the chat when it was put there, the sender included (game #1993). Not read by the search. */
  seenBy?: string[];
  textState: string;
  textChars: number;
  expiresAt: Date | null;
  createdAt: Date;
}

/** What the bot is told about a file. */
export interface BotFileView {
  ref: string;
  name: string;
  kind: string;
  source: string;
  mimeType: string | null;
  sizeBytes: number | null;
  line: string | null;
  /** For a file the bot made: the tool and what it asked that tool for, so it can make one like it again. */
  made: { with: string; prompt: string | null } | null;
  /** How long a song, voice note or video is, and how many pages a document has, when known. */
  lengthSeconds: number | null;
  pages: number | null;
  /** Where to open it again. */
  store: FileStore;
  /** It belongs to the person asking. */
  mine: boolean;
  /** It came in the chat they are asking in. */
  inThisChat: boolean;
  text: { state: string; chars: number };
  createdAt: string;
}

function inThisChat(row: Pick<FileRow, 'chatKind' | 'chatRef'>, chat: Chat): boolean {
  return row.chatKind === chat.kind && row.chatRef === chat.ref;
}

export function viewOf(row: FileRow, who: Who, chat: Chat): BotFileView {
  return {
    ref: shortIdOf(row.number),
    name: row.name,
    kind: row.kind,
    source: row.source,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    line: row.line,
    made: row.madeWith ? { with: row.madeWith, prompt: row.madePrompt } : null,
    lengthSeconds: row.lengthSeconds,
    pages: row.pages,
    store: row.bucket && row.fileId ? { bucket: row.bucket, fileId: row.fileId } : { url: row.url ?? '' },
    mine: who.userId !== null && row.ownerId === who.userId,
    inThisChat: inThisChat(row, chat),
    text: { state: row.textState, chars: row.textChars },
    createdAt: row.createdAt.toISOString(),
  };
}

/** Gone for everyone: a guest's after the guest days, anyone's past the days the super admin keeps files findable. */
export function hasGone(row: Pick<FileRow, 'expiresAt' | 'createdAt'>, limits: FileLimits, now: Date): boolean {
  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) return true;
  return limits.findable > 0 && now.getTime() - row.createdAt.getTime() > limits.findable * DAY_MS;
}

/** The person it belongs to, from any chat with this bot; anyone else only in the chat it came in. */
export function canUse(row: Pick<FileRow, 'ownerId' | 'chatKind' | 'chatRef'>, who: Who, chat: Chat): boolean {
  if (who.userId !== null && row.ownerId === who.userId) return true;
  return inThisChat(row, chat);
}

/**
 * A call for a reply that other people in the chat read too (game #1993). A file is like anything else a bot remembers:
 * sent while nobody else was there, it stays with its person. So such a reply uses a file only when everyone who reads
 * the reply was in the chat when the file was put there: the person who asked, and `others`, everyone else in the
 * bubble or meeting room now, by the ids the bot server names people by. Any other file answers as if it never was.
 */
export interface ForEveryoneHere {
  everyoneHere?: boolean | null;
  others?: string[] | null;
}

/** The most people kept or asked about for one file: more than a meeting room holds. */
export const MAX_PEOPLE_THERE = 200;
const MAX_PERSON_ID_LENGTH = 320;

/**
 * Ids of people as the bot server names them, each once. Someone it cannot name has no id (it sends a mark of one
 * character for them, or nothing): they are never kept as having been there.
 */
export function peopleIds(ids: readonly (string | null | undefined)[]): string[] {
  const clean = ids.map((id) => (typeof id === 'string' ? id.trim() : '')).filter((id) => id.length >= 2 && id.length <= MAX_PERSON_ID_LENGTH);
  return [...new Set(clean)].slice(0, MAX_PEOPLE_THERE);
}

/**
 * Everyone who reads a reply other people read: the person who asked and the others, by id. Null when one of them cannot
 * be named, or nobody else was named at all: then nobody can be checked, and no file is used.
 */
export function readersOf(who: Who, call: ForEveryoneHere): string[] | null {
  const others = call.others ?? [];
  if (others.length === 0 || others.length > MAX_PEOPLE_THERE) return null;
  const ids = [who.personRef, ...others].map((id) => (typeof id === 'string' ? storedPlayerId(id.trim()) : ''));
  // Someone the bot server could not name (no id, or its one-character mark in place of one)
  if (ids.some((id) => id.length < 2 || id.length > MAX_PERSON_ID_LENGTH)) return null;
  return [...new Set(ids)];
}

/** Whether everyone who reads the reply was there when the file was put in a chat. */
export function seenByAll(row: Pick<FileRow, 'seenBy'>, readers: string[] | null): boolean {
  // A reader recorded by email, by the release before #505, is the same reader
  const seenBy = (row.seenBy ?? []).map(storedPlayerId);
  return readers !== null && readers.length > 0 && readers.every((id) => seenBy.includes(id));
}

export async function loadUsable(call: BotCall & ForEveryoneHere & { ref: string }, who: Who, ctx: Context): Promise<FileRow> {
  const number = numberOfShortId(call.ref);
  if (number === null) throw notFound();
  const row = await prisma.botFile.findUnique({ where: { botId_number: { botId: call.botId, number } } });
  // One that has gone, or that this person may not use, looks the same as one that never was
  if (!row || hasGone(row, limitsOf(ctx), ctx.now) || !canUse(row, who, call.chat)) throw notFound();
  if (call.everyoneHere === true && !seenByAll(row, readersOf(who, call))) throw notFound();
  return row;
}

export interface AddInput extends BotCall {
  source: FileSource;
  kind: FileKind;
  name: string;
  mimeType?: string | null;
  sizeBytes?: number | null;
  store: FileStore;
  line?: string | null;
  /** For a file the bot made: the tool it used and what it asked for. Kept only when the bot sent it. */
  madeWith?: string | null;
  madePrompt?: string | null;
  lengthSeconds?: number | null;
  pages?: number | null;
  /** The stored file is known to be theirs: the bot server uploaded it, or the uploader's receipt names the sender. */
  uploadProven?: boolean | null;
  /**
   * Everyone else who was in the bubble or meeting room when it was put in the chat (game #1993), by the ids the bot
   * server names people by. Left out or empty: nobody else was there. The person themselves is always counted.
   */
  others?: string[] | null;
}

/**
 * A prompt as written (its lines kept), without the characters the database can't keep, or null when empty. It is kept
 * up to the super admin's "Text kept from a file", like a document's text.
 */
function cleanPrompt(value: string | null | undefined, max: number): string | null {
  if (typeof value !== 'string') return null;
  const prompt = clipText(value.replace(LONE_SURROGATE, '').replace(/\u0000/g, '').trim(), max).trim();
  return prompt.length > 0 ? prompt : null;
}

/**
 * The bot's next file number, counted up in one statement. Whoever takes one holds the counter until their transaction ends,
 * and both sides take it before they look: a file being added is either written before a Forget's last look for files, or
 * looks for the Forget's mark after it is there. However long either one stands still, nothing falls between them.
 */
export async function nextFileNumber(db: Prisma.TransactionClient, botId: string): Promise<number> {
  const counter = await db.botFileCounter.upsert({ where: { botId }, create: { botId, last: 1 }, update: { last: { increment: 1 } } });
  return counter.last;
}

/**
 * Adds a file to the bot's list for the person. The short id comes from one counter per bot, counted up in a single
 * statement, so a direct message and a bubble adding files in the same second never get the same one.
 */
export async function addFile(input: AddInput, ctx: Context = defaultContext()): Promise<{ file: BotFileView; hidden: boolean }> {
  const name = cleanLine(input.name, MAX_FILE_NAME_LENGTH);
  if (!name) throw new BotFileError('name_required', 422, 'A file needs a name.');
  const store = checkStore(input.store);
  const uploadProven = input.uploadProven === true;
  const madeWith = input.source === 'bot' ? cleanLine(input.madeWith, MAX_TOOL_NAME_LENGTH) : null;
  const copy = { botId: input.botId, bucket: null, fileId: null, url: null, ...store, source: input.source, chatKind: input.chat.kind, uploadProven };
  const { hidden } = await passBotGate(input).catch(async (error: unknown) => {
    await dropCopyForPurged(copy);
    throw error;
  });
  const who = await resolvePerson(input.person);
  // A full Drive takes nothing new from its owner. What is there stays, and what the Brick makes is still kept
  const hasRoom = input.source === 'person' && who.userId ? await driveRoomCheck(input.botId, who.userId, input.sizeBytes ?? null, ctx.now) : null;
  let purged = false;
  const row = await prisma.$transaction(
    async (tx) => {
      // The purge's lock, the turn with the deletes, then the Brick and its counter: the order a purge takes them in. A file is added before the purge
      // reads what it has to take out of the uploader, or not at all
      purged = await purgedUnderLock(tx, input.botId);
      if (purged) return null;
      // Before the Brick and the counter: this holds neither while it waits for a Forget, which may itself wait for a delete
      // of the Brick, and takes the counter after its turn too
      const stored = 'fileId' in store ? [store.fileId] : idsALinkHolds(store.url);
      if (stored.length > 0 && (await goingCopies(tx, stored)).size > 0) throw gone();
      if (hasRoom && !(await hasRoom(tx))) throw new BotFileError('drive_full', 409, 'Your Drive is full.');
      await tx.$executeRaw`SELECT 1 FROM "bots" WHERE "id" = ${input.botId} FOR KEY SHARE`;
      const number = await nextFileNumber(tx, input.botId);
      if (await isForgotten(input.botId, who, tx)) return null;
      return tx.botFile.create({
        data: {
          botId: input.botId,
          number,
          ownerId: who.userId,
          personRef: who.personRef,
          source: input.source,
          kind: input.kind,
          name,
          mimeType: cleanLine(input.mimeType, 255),
          sizeBytes: input.sizeBytes ?? null,
          bucket: 'bucket' in store ? store.bucket : null,
          fileId: 'fileId' in store ? store.fileId : null,
          url: 'url' in store ? store.url : null,
          uploadProven,
          line: cleanLine(input.line, MAX_FILE_LINE_LENGTH),
          ...(madeWith ? { madeWith, madePrompt: cleanPrompt(input.madePrompt, limitsOf(ctx).text) } : {}),
          lengthSeconds: input.lengthSeconds ?? null,
          pages: input.pages ?? null,
          chatKind: input.chat.kind,
          chatRef: input.chat.ref,
          // In a direct message nobody else is ever there, whatever was sent
          seenBy: peopleIds([who.personRef, ...(input.chat.kind === 'nearby' ? (input.others ?? []) : [])].map((id) => (typeof id === 'string' ? storedPlayerId(id.trim()) : id))),
          expiresAt: who.userId ? null : new Date(ctx.now.getTime() + limitsOf(ctx).guestDays * DAY_MS),
          createdAt: ctx.now,
        },
      });
    },
    // As long as a Forget may take (inStoredDeletes): it waits for one that is under way
    { timeout: 120_000 },
  );
  if (purged) {
    await dropCopyForPurged(copy);
    throw new BotFileError('bot_not_found', 404, 'No such Brick.');
  }
  if (!row) {
    await dropRefusedCopy(copy);
    throw forgotten();
  }
  pruneSometimes(ctx);
  return { file: viewOf(row, who, input.chat), hidden };
}

export async function getFile(input: BotCall & ForEveryoneHere & { ref: string }, ctx: Context = defaultContext()): Promise<{ file: BotFileView; hidden: boolean }> {
  const { hidden } = await passBotGate(input);
  const who = await resolvePerson(input.person);
  const row = await loadUsable(input, who, ctx);
  pruneSometimes(ctx);
  return { file: viewOf(row, who, input.chat), hidden };
}

/** The text split into parts, never through the middle of an emoji. */
export function splitText(text: string, size = TEXT_PART_CHARS): { number: number; start: number; text: string }[] {
  const parts: { number: number; start: number; text: string }[] = [];
  let start = 0;
  while (start < text.length) {
    const piece = clipText(text.slice(start), size);
    // clipText drops a lone first half at the end; a part of one character that is half an emoji still moves on
    const length = piece.length > 0 ? piece.length : 1;
    parts.push({ number: parts.length + 1, start, text: text.slice(start, start + length) });
    start += length;
  }
  return parts;
}

export interface KeepTextInput extends BotCall {
  ref: string;
  /**
   * One piece of the file's text (up to TEXT_PIECE_CHARS), read by the bot server after the reply; or `failed` when it
   * could not be read.
   */
  text?: string | null;
  /** Where the piece starts in the whole text: 0 starts again in place of anything kept, more goes on from there. */
  from?: number | null;
  /** This piece ends the text. Without it the file reads as still being kept. */
  last?: boolean | null;
  failed?: boolean;
}

const HIGH_HALF = /[\uD800-\uDBFF]$/;

/**
 * Keeps a file's text, up to the super admin's limit, piece by piece. A piece from 0 replaces any text kept before; each
 * next one starts where the last ended. The bot server reads the whole file in the background after the reply; a
 * failure there marks the file and never touches the reply.
 */
/**
 * Keeps the fingerprint of a file's content (SHA-256), which the bot server works out after the file is on the list: how
 * the Drive tells a second copy of a file from another file. Only the person's own file of this Brick. Its size comes with it,
 * kept when the file came with none.
 */
export async function keepFingerprint(input: BotCall & { ref: string; sha256: string; sizeBytes?: number }, ctx: Context = defaultContext()): Promise<{ file: BotFileView; hidden: boolean }> {
  const { hidden } = await passBotGate(input);
  const who = await resolvePerson(input.person);
  const row = await loadUsable(input, who, ctx);
  if (await isForgotten(input.botId, who)) throw forgotten();
  // Theirs: sent by them or made for them, not one they can only see because they were in the chat
  if (!((who.userId && row.ownerId === who.userId) || row.personRef === who.personRef)) throw notFound();
  await prisma.botFile.updateMany({ where: { id: row.id }, data: { sha256: input.sha256, ...(row.sizeBytes == null && input.sizeBytes ? { sizeBytes: input.sizeBytes } : {}) } });
  return { file: viewOf({ ...row, sizeBytes: row.sizeBytes ?? (input.sizeBytes || null) }, who, input.chat), hidden };
}

export async function keepFileText(input: KeepTextInput, ctx: Context = defaultContext()): Promise<{ file: BotFileView; hidden: boolean }> {
  const hasText = typeof input.text === 'string';
  if (hasText === (input.failed === true)) throw new BotFileError('text_or_failed', 422, 'Send the text, or that it failed, not both and not neither.');
  const from = input.from ?? 0;
  const last = input.last ?? true;
  // The null character can't be kept as text in Postgres: a space in its place keeps where the next piece starts
  const piece = hasText ? (input.text as string).replace(/\u0000/g, ' ') : '';
  if (piece.length > TEXT_PIECE_CHARS) throw new BotFileError('piece_too_large', 413, `Send the text in pieces of up to ${TEXT_PIECE_CHARS.toLocaleString('en')} characters.`);
  // Each piece is kept as text of its own, and half an emoji can't be
  if (!last && HIGH_HALF.test(piece)) throw new BotFileError('split_emoji', 422, 'A piece may not end in the middle of an emoji.');
  // Half an emoji anywhere else can't be kept as text either: one replacement character in its place keeps the length,
  // so where the next piece starts is the same
  const kept = piece.replace(LONE_SURROGATE, '\uFFFD');
  const limit = limitsOf(ctx).text;
  if (from + piece.length > limit) {
    throw new BotFileError('too_much_text', 413, `Text kept from a file is set to ${limit.toLocaleString('en')} characters.`);
  }
  const { hidden } = await passBotGate(input);
  const who = await resolvePerson(input.person);
  const row = await loadUsable(input, who, ctx);
  if (await isForgotten(input.botId, who)) throw forgotten();
  if (hasText && from > 0 && (row.textState !== 'reading' || from !== row.textChars)) {
    throw new BotFileError('out_of_order', 409, `Send the pieces in order: the next one starts at ${row.textState === 'reading' ? row.textChars : 0}.`);
  }
  const starting = !hasText || from === 0;
  const before = starting ? 0 : await prisma.botFilePart.count({ where: { botFileId: row.id } });
  const parts = splitText(kept).map((part) => ({ ...part, number: before + part.number, start: from + part.start }));
  const chars = hasText ? from + piece.length : 0;
  const textState = !hasText ? 'failed' : !last ? 'reading' : chars > 0 ? 'kept' : 'none';
  let updated: FileRow;
  try {
    const steps = [
      ...(starting ? [prisma.botFilePart.deleteMany({ where: { botFileId: row.id } })] : []),
      prisma.botFilePart.createMany({ data: parts.map((part) => ({ botFileId: row.id, ...part })) }),
      prisma.botFile.update({ where: { id: row.id }, data: { textState, textChars: chars } }),
    ];
    updated = (await prisma.$transaction(steps)).at(-1) as FileRow;
  } catch (error) {
    // Forgotten or gone in the meantime: the same answer as a file that is not there
    if (!(await prisma.botFile.findUnique({ where: { botId_number: { botId: row.botId, number: row.number } } }))) throw notFound();
    // Two pieces for the same place at once (a retry while the first is still going): the first one is kept
    if ((error as { code?: unknown })?.code === 'P2002') {
      throw new BotFileError('out_of_order', 409, 'Another piece for this place was kept at the same moment. Send the next piece from where the text ends.');
    }
    throw error;
  }
  return { file: viewOf(updated, who, input.chat), hidden };
}

/**
 * Forget (#435) for files: one person (by the id the bot server named them by, and their account), or everyone. The
 * person's artifacts stay: they have their own delete.
 */
export function forgetFilesWhere(botId: string, person: { userUuid: string | null; userId: string | null } | 'everyone') {
  if (person === 'everyone') return { botId };
  const of = [
    ...(person.userUuid ? [{ personRef: person.userUuid }] : []),
    ...(person.userId ? [{ ownerId: person.userId }] : []),
  ];
  // Nobody named: match nothing rather than the whole bot
  return of.length > 0 ? { botId, OR: of } : { botId, id: { in: [] as string[] } };
}

const PRUNE_BATCH = 100;
const PRUNE_EVERY_MS = 60_000;
let lastPruneAt = 0;

/** For tests: let the next call tidy up at once. */
export function resetFilePruneClock(): void {
  lastPruneAt = 0;
}

/**
 * Removes guests' files past their day and, when the super admin keeps files for a number of days, older ones. The stored
 * copy made for a direct chat goes with its row (lib/brick-files); one sent in a nearby chat stays for the others who were there.
 */
export async function pruneGoneFiles(ctx: Context = defaultContext()): Promise<number> {
  const { findable } = limitsOf(ctx);
  const gone: object[] = [{ expiresAt: { lte: ctx.now } }];
  // A guest's row has its own day and waits for it: past the findable days it is no longer found, and its stored copy is still theirs
  if (findable > 0) gone.push({ expiresAt: null, createdAt: { lte: new Date(ctx.now.getTime() - findable * DAY_MS) } });
  const rows = await prisma.botFile.findMany({ where: { OR: gone }, select: { id: true }, take: PRUNE_BATCH });
  if (rows.length === 0) return 0;
  return deleteFileRows({ id: { in: rows.map((row) => row.id) } });
}

/** The tidy-up from the add and read paths, once a minute at most, never in the way of the answer. */
function pruneSometimes(ctx: Context): void {
  const at = ctx.now.getTime();
  if (at - lastPruneAt < PRUNE_EVERY_MS) return;
  lastPruneAt = at;
  void pruneGoneFiles(ctx).catch((error) => { console.error('Could not clear gone bot files:', error instanceof Error ? error.message : 'unknown'); reportFailure('lib/bot-files', 'Could not clear gone bot files', error); });
  void purgeOldTrash(ctx.now).catch((error) => { console.error('Could not clear old deleted files:', error instanceof Error ? error.message : 'unknown'); reportFailure('lib/bot-files', 'Could not clear old deleted files', error); });
}
