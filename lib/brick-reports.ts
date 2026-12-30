import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { reportTool, reasonsFor, versionAtLeast, VERSION, EVENT_KEY } from './report-codes';
import { type AiFacts, type ReplyFacts, type ReportFacts, type RunFacts } from './report-facts';
import { prisma } from '@/lib/db';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import { isAppKey } from '@/lib/provider-apps/key';
import { namesOf } from '@/lib/provider-apps/resolve';

/**
 * Brick reports (mock "Brick reports inbox"): when a Brick can't do something, a tool or App fails, someone corrects it, or it has an idea,
 * it sends a note to the Universe team. A note the Brick sends on its own is product-only: what kind, which area, which of its own tools or
 * which App from the catalog was running, how it failed, and whether it tried again, all from fixed lists and filled from what ran. It holds
 * no words: its title is built here from those fixed words. A person's own words go with a note only when they press Send on the exact,
 * cleaned words the chat shows them (emails, phone numbers, links, @names, keys, dates and long numbers taken out). Notes alike (the same
 * kind, area, tool and failure) are one problem, and the inbox counts and ranks problems across every Brick. People are counted as a
 * one-way hash. The Brick is kept only to tell its owner when a fix ships; no screen shows which Brick, owner, world or room sent a note.
 *
 * A note sent again with the same reference (the chat's message and what it is about) is the same note: the chat gets the same receipt and
 * key back, so an answer lost on the way never makes a second note. Taking a note back empties it at once.
 *
 * A lost receipt: the bot server confirms each note once the chat message carrying its receipt (and Take it back) went out. A note never
 * confirmed within RECEIPT_WAIT_MS (the answer or the message was lost, the chat was cleared) is withdrawn automatically, exactly like Take
 * it back, so no note stays that its chat cannot see or take back. A chat that opens a note (its words, its status) proves it got it.
 *
 * Deleting: deleting the chat changes nothing for a note already sent; Take it back (24 hours, anyone in the chat) is the way. Deleting the
 * Brick keeps its notes counted with no link to the Brick (the link is set to null); words a person chose to send stay, since they are the
 * sender's and not the owner's. Deleting a person's account must call forgetReportWordsOf with their User.uuid (not User.id), which empties the words they sent.
 *
 * Words people add are untrusted: whatever reads notes later (the weekly sort, lessons that go into every Brick's rules) must treat them
 * as data inside a fenced block, never as instructions; a lesson may come only from a problem with notes from 3 or more different owners,
 * and never copies a note's words.
 */

export const REPORT_KINDS = ['problem', 'cant_do', 'friction', 'idea'] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];
export const REPORT_AREAS = ['apps', 'computer', 'pages', 'chat', 'voice', 'map', 'memory', 'files', 'credit', 'tasks', 'other'] as const;
export type ReportArea = (typeof REPORT_AREAS)[number];
export const REPORT_EFFECTS = ['stopped', 'slowed', 'idea'] as const;
export type ReportEffect = (typeof REPORT_EFFECTS)[number];
/** The inbox's tabs. */
export const REPORT_STATES = ['new', 'working', 'fixed'] as const;
export type ReportTab = (typeof REPORT_STATES)[number];
/** Where a problem stands: a tab, or closed as not a problem (it works as meant), which is listed under Fixed with its own badge. */
export type ReportState = ReportTab | 'not_a_problem';

export const TITLE_MAX = 80;
/** A person's own words on a note. */
export const TEXT_MAX = 280;
/** How a step failed, from what it answered (bot server) or from the kind of note when no step ran. */
export const REPORT_FAILURES = ['failed', 'signed_out', 'timed_out', 'not_allowed', 'no_result', 'missing_ability', 'corrected', 'idea', 'repeated'] as const;
export type ReportFailure = (typeof REPORT_FAILURES)[number];
/** One of the Brick's own tools (snake_case), `app:<catalog key>`, `app` for any other App, or `none`. */
export const OPERATION_PATTERN = /^(?:none|app|app:[a-z0-9][a-z0-9_.-]{0,59}|[a-z][a-z0-9_]{1,59})$/;
/** Notes one Brick sends in a day (UTC), the same for its own key and Universe AI: it keeps one Brick in a loop from filling the inbox. */
export const NOTES_PER_BRICK_PER_DAY = 10;
/** How long the chat can take a note back. */
export const TAKE_BACK_MS = 24 * 60 * 60 * 1000;
/** How long a note waits for the bot server to confirm its receipt reached the chat before it is withdrawn. */
export const RECEIPT_WAIT_MS = 15 * 60 * 1000;

const DAY = 24 * 60 * 60 * 1000;
const WEEK = 7 * DAY;

// ---------------------------------------------------------------- cleaning

/** `\p{M}` in the patterns below: the marks a letter is written with (the vowels of भारत), without which half an address would stay. */
// The part after the @ may be missing from a match, so a long run with no @ is read once and not again from each of its
// characters. Only a match that has it is an address
const EMAIL = /[\p{L}\p{M}\p{N}._%+-]+(@[\p{L}\p{M}\p{N}-]+(?:\.[\p{L}\p{M}\p{N}-]+)+)?/gu;
/** Any scheme with `//` (https, ftp, and written-around ones like hxxps). */
const SCHEME = /\b[a-z][a-z0-9+.-]{1,20}:\/\/\S*/giu;
/** Addresses that need no `//`. */
const URI = /\b(?:mailto|tel|sms|matrix|data|javascript|file):\S+/giu;
const WWW = /\bwww\.\S+/giu;
/** An address written around a filter: example[.]com, example (dot) com. */
const OBF_DOMAIN = /\S+\s*[\[(]\s*(?:\.|dot)\s*[\])]\s*\S+/giu;
/**
 * The endings a file name is kept with. Every other name.ending goes, since any ending can be a web address (.it, .nl, .travel). `.ai`,
 * `.so`, `.io`, `.me`, `.app` and `.dev` are not here: they are web addresses as often as file names.
 */
const FILE_EXT = new Set(['js', 'ts', 'tsx', 'jsx', 'json', 'html', 'htm', 'css', 'md', 'txt', 'csv', 'pdf', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'mp3', 'mp4', 'py', 'sh', 'yml', 'yaml', 'zip', 'docx', 'xlsx', 'pptx']);
/** Bounded by any script's letters and digits, not `\b` (which knows only a to z): пример.com and example.рф are web addresses too. */
// The ending has no longest length: with its marks one can be any length, and one that is not matched leaves the whole address.
// Nor does a "_" or "-" beside an address keep it: _example.com_ is one in italics
const DOMAIN = /(?<![\p{L}\p{M}\p{N}-])[\p{L}\p{M}\p{N}-]+(?:\.[\p{L}\p{M}\p{N}-]+)*\.(\p{L}[\p{L}\p{M}]+)(?![\p{L}\p{M}\p{N}])(?:\/\S*)?/giu;
// A mark is not left out of what may stand before the @: the word before it can end in one (से@sara)
const AT_NAME = /(^|[^\p{L}\p{N}_])(?:@[\p{L}\p{M}\p{N}_]+(?:[.-][\p{L}\p{M}\p{N}_]+)*)+/gu;
/** 16 or more letters, digits and _-+/= mixing letters and digits: keys, tokens and ids. */
const TOKEN = /[A-Za-z0-9_\-+/=]{16,}/g;
/** Seven or more digits with the spaces, dashes, dots and brackets a phone number (or a full date, which can be a birth date) is written with. */
const PHONE = /\+?\(?\p{Nd}[\p{Nd}\s().-]{5,}\p{Nd}/gu;
const LONG_NUMBER = /\p{Nd}{5,}/gu;
/** A date written with slashes (25/12/1990, 1990/12/25, 3/4/90): too few digits for PHONE, and a date can be a birth date. */
const SLASH_DATE = /(?<!\p{Nd})\p{Nd}{1,4}\s?\/\s?\p{Nd}{1,2}\s?\/\s?\p{Nd}{1,4}(?!\p{Nd})/gu;
/** Where the digits 0 to 9 start in the scripts people write numbers in most (Arabic, Persian, Devanagari, Bengali, Thai, full width). */
const DIGIT_ZEROS = [0x660, 0x6f0, 0x966, 0x9e6, 0xe50, 0xff10];

/** Digits of other scripts as 0 to 9, so a phone number in Arabic digits is read as one. */
function asciiDigits(text: string): string {
  return text.replace(/\p{Nd}/gu, (digit) => {
    const code = digit.codePointAt(0) ?? 0;
    for (const zero of DIGIT_ZEROS) if (code >= zero && code < zero + 10) return String(code - zero);
    return digit;
  });
}

/**
 * A note's text with nothing that points at a person or a place: emails, links and web addresses (with or without https://, or written
 * around a filter), @names, keys and ids, phone numbers, dates and numbers of five digits or more are removed, in any script's digits
 * and with invisible characters taken out first. A file name stays only with a common file ending. Spaces are folded and the text is cut
 * to `max` characters, never inside one.
 */
export function cleanReportText(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return '';
  let text = asciiDigits(raw.normalize('NFKC'))
    .replace(/\p{Cf}+/gu, '')
    .replace(/\p{Cc}+/gu, ' ');
  text = text
    .replace(EMAIL, (match: string, domain?: string) => (domain ? ' ' : match))
    .replace(SCHEME, ' ')
    .replace(URI, ' ')
    .replace(WWW, ' ')
    .replace(OBF_DOMAIN, ' ')
    .replace(DOMAIN, (match: string, ending: string) => (FILE_EXT.has(ending.toLowerCase()) && !match.includes('/') ? match : ' '))
    .replace(AT_NAME, '$1 ');
  text = text.replace(TOKEN, (match) => (/[A-Za-z]/.test(match) && /\d/.test(match) ? ' ' : match));
  text = text.replace(SLASH_DATE, ' ');
  text = text.replace(PHONE, (match) => ((match.match(/\p{Nd}/gu)?.length ?? 0) >= 7 ? ' ' : match)).replace(LONG_NUMBER, ' ');
  text = text.replace(/\s+/g, ' ').replace(/\s+([,.;:!?])/g, '$1').trim();
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max).join('').trim() : text;
}

// ---------------------------------------------------------------- titles

const FAILURE_WORDS: Record<ReportFailure, string> = {
  failed: 'Failed',
  signed_out: 'Signed out',
  timed_out: 'Timed out',
  not_allowed: 'Not allowed',
  no_result: 'Gave nothing back',
  missing_ability: 'Can’t do it yet',
  corrected: 'Corrected or unhappy',
  idea: 'Idea',
  repeated: 'Repeated an alert',
};
const AREA_TITLE: Record<ReportArea, string> = {
  apps: 'Apps',
  computer: 'Computer',
  pages: 'Pages',
  chat: 'Chat',
  voice: 'Voice',
  map: 'Map',
  memory: 'Memory',
  files: 'Files',
  credit: 'Credit',
  tasks: 'Checks and goals',
  other: 'Other',
};

/**
 * What ran, in plain words: a catalog App by its name ("Gmail App"), any other App as "an App", and the Brick's own tools (and nothing)
 * by their area ("Pages"). A tool's own name (make_artifact) is only the grouping key, never a title.
 */
function operationWords(operation: string, area: ReportArea, appNames: ReadonlyMap<string, string>): string {
  if (operation === 'app') return 'an App';
  if (operation.startsWith('app:')) return `${appNames.get(operation.slice(4)) ?? 'An'} App`;
  return AREA_TITLE[area];
}

/** At most `max` characters, cut by whole characters (code points), never through an emoji or other two-part character. */
function cutTo(text: string, max: number): string {
  return text.length <= max ? text : Array.from(text).slice(0, max).join('');
}

/** A note's title, from fixed words only: "Signed out: Gmail App", "Can’t do it yet: Pages", "Timed out: an App". Never words from a chat. */
export function reportTitle(note: { area: ReportArea; operation: string; failure: ReportFailure }, appNames: ReadonlyMap<string, string> = new Map()): string {
  // A check that told the same thing again (mock "tell once", 6 Dec): the title is the problem itself; its area ("Checks and goals") is shown beside it
  if (note.failure === 'repeated') return FAILURE_WORDS.repeated;
  return cutTo(`${FAILURE_WORDS[note.failure]}: ${operationWords(note.operation, note.area, appNames)}`, TITLE_MAX);
}

/**
 * `app:<key>` stays only for an App Universe knows by a public name: one in the catalog, GitHub through Universe's own GitHub App, or a ready-made
 * App the provider lists (its name from that list, or a super admin's own); any other App is `app`, with no name. An App the bot server knows only
 * by its connection (`app` with `appConnectionId`) is named by the catalog entry, GitHub or ready-made App that connection was made from, if any: the
 * name a person gave their own App is never used, and the connection is only looked up (and only the Brick owner's own), never kept.
 */
async function checkedOperation(operation: string, ownerId: string, appConnectionId?: string | null): Promise<{ operation: string; appNames: Map<string, string> }> {
  const unnamed = { operation: operation.startsWith('app:') ? 'app' : operation, appNames: new Map<string, string>() };
  // The keys to try, in order. A connection is only looked at when it is the Brick owner's own: one from anyone else names nothing.
  let keys: string[] = [];
  if (operation.startsWith('app:')) keys = [operation.slice(4)];
  else if (operation === 'app' && appConnectionId) {
    const connection = await prisma.appConnection.findFirst({ where: { id: appConnectionId, ownerId }, select: { catalogKey: true, providerToolkit: true } });
    // A catalog key no list knows any more does not hide the ready-made App the connection was also made from
    keys = [connection?.catalogKey, connection?.providerToolkit].filter((one): one is string => !!one);
  }
  for (const key of keys) {
    // Universe's own GitHub (its connection's key is '@github') is no entry of the list, but everyone knows it by name: a note about it says "GitHub App"
    // (permission card, 7 Dec 2026). `app:github` (what such a note is kept under) is the same App, sent by its kept name
    if (key === '@github' || key === 'github') return { operation: 'app:github', appNames: new Map(GITHUB_NAMES) };
    const entry = await prisma.appCatalogEntry.findUnique({ where: { key }, select: { key: true, name: true } });
    if (entry) return { operation: `app:${entry.key}`, appNames: new Map([[entry.key, cutName(entry.name)]]) };
    // A ready-made App: only one the provider's list (or a super admin) names is kept, by that public name
    const readyMade = isAppKey(key) ? (await namesOf([key])).get(key) : undefined;
    if (readyMade) return { operation: `app:${key}`, appNames: new Map([[key, cutName(readyMade)]]) };
  }
  return unnamed;
}

/** An App's public name, at most 40 characters, cut by whole characters (never through an emoji or other two-part character). */
const cutName = (name: string) => cutTo(name, 40);

/** Universe's own GitHub, by the name everyone knows it by: fixed, so a note kept about it keeps its title whatever changes since. */
const GITHUB_NAMES: ReadonlyMap<string, string> = new Map([['github', 'GitHub']]);

// ---------------------------------------------------------------- intake

export interface NoteInput {
  code?: string;
  botId: string;
  /** Who was in the chat, in the words reply windows use (person:<id>, guest:<id>). Kept only as a one-way hash. */
  personKey?: string | null;
  /** The bot server's reference for this note (a hash of the chat's message and what the note is about): the same note sent again. */
  ref: string;
  kind: ReportKind;
  area: ReportArea;
  operation: string;
  /** For `app`: the connection the App ran on, only to find the catalog entry it came from. Never kept. */
  appConnectionId?: string | null;
  failure: ReportFailure;
  retried: boolean;
  effect: ReportEffect;
  /** Words the Brick drafted with the person: cleaned and shown back, never kept here. */
  draftWords?: unknown;
  context?: NoteContext | null;
}

/** What the bot server already knew when the note was sent, with no words in it. */
export interface NoteContext {
  ownKey?: boolean;
  gameVersion?: string;
  model?: string;
  /** Counts of a reply cut off at its length limit. */
  reply?: ReplyFacts;
  ai?: AiFacts;
  run?: RunFacts;
}

/**
 * The context as it is kept. On an owner's own key a model id can be a private name (their own server, a trained copy), so it is kept
 * only when Universe runs that model itself; otherwise nothing of it is stored. On Universe AI it is the server's own setting.
 */
async function keptContext(context: NoteContext | null | undefined): Promise<NoteContext | null> {
  if (!context) return null;
  const { model, ...rest } = context;
  if (!model || context.ownKey === false) return context;
  const known = await prisma.botsAiProvider.findFirst({ where: { ownerId: null, model }, select: { providerId: true } });
  return known ? context : rest;
}

/** The note as it was kept: what the chat shows under "What was sent". */
export interface SentNote {
  kind: ReportKind;
  area: ReportArea;
  title: string;
  operation: string;
  failure: ReportFailure;
  retried: boolean;
  effect: ReportEffect;
}

export type NoteOutcome =
  | { sent: true; id: string; takeBackKey: string; note: SentNote; again?: true; takenBack?: true; wordsPreview?: string }
  | { sent: false; reason: 'limit' | 'unknown_brick' };

/** A one-way hash of who was in the chat, marked only `g:` for a guest or `p:` for someone signed in: guests count less, since a guest id is cheap to change. */
const personHash = (key: string) => `${key.startsWith('guest:') ? 'g' : 'p'}:${createHash('sha256').update(`brick-report:${key}`).digest('hex').slice(0, 32)}`;
const keyHash = (key: string) => createHash('sha256').update(`brick-report-take-back:${key}`).digest('hex');
const dayOf = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

type KeptRow = { id: string; kind: string; area: string; operation: string; failure: string; retried: boolean; effect: string; takeBackSealed: string; takenBackAt: Date | null };

/** The receipt a note already kept answers with, the same as the first time (its key unsealed), when it is sent again. */
function receiptOf(row: KeptRow, title: string, wordsPreview: string): NoteOutcome {
  return {
    sent: true,
    id: row.id,
    takeBackKey: decryptApiKey(row.takeBackSealed),
    note: { kind: row.kind as ReportKind, area: row.area as ReportArea, title, operation: row.operation, failure: row.failure as ReportFailure, retried: row.retried, effect: row.effect as ReportEffect },
    again: true,
    ...(row.takenBackAt ? { takenBack: true as const } : {}),
    ...(wordsPreview ? { wordsPreview } : {}),
  };
}

const KEPT_SELECT = {
  id: true,
  kind: true,
  area: true,
  operation: true,
  failure: true,
  retried: true,
  effect: true,
  takeBackSealed: true,
  takenBackAt: true,
  // The title its receipt showed (notes kept since it is stored), else the title its problem was kept under
  title: true,
  problem: { select: { title: true } },
} as const;

/**
 * Keeps one note and counts it into its problem (the same kind, area, tool and failure), or starts one. A note on a problem marked fixed
 * takes it back to New as "came back". At most NOTES_PER_BRICK_PER_DAY a day per Brick. The same reference sent again answers the note
 * kept the first time, with its key, and keeps nothing new. Draft words come back cleaned (`wordsPreview`) and are not kept.
 */
export async function recordReportNote(input: NoteInput, now: Date = new Date()): Promise<NoteOutcome> {
  // Only a Brick sends notes: a room bot has no owner, and a deleted Brick is off
  const bot = await prisma.bot.findUnique({ where: { id: input.botId }, select: { id: true, ownerId: true, owner: { select: { uuid: true } }, deletedAt: true } });
  if (!bot || !bot.ownerId || bot.deletedAt) return { sent: false, reason: 'unknown_brick' };
  // A visitor's note never prompts a message to the owner. Recheck ownership again at dispatch.
  const ownerHash = bot.owner && input.personKey === 'person:' + bot.owner.uuid ? createHash('sha256').update(bot.ownerId).digest('hex') : null;
  if (input.code !== undefined && !reasonsFor(input.operation, input.failure).includes(input.code)) throw new Error('Invalid report code');
  const { operation, appNames } = await checkedOperation(input.operation, bot.ownerId, input.appConnectionId);
  const note: SentNote = {
    kind: input.kind,
    area: input.area,
    title: reportTitle({ area: input.area, operation, failure: input.failure }, appNames),
    operation,
    failure: input.failure,
    retried: input.retried,
    effect: input.effect,
  };
  const wordsPreview = cleanReportText(input.draftWords, TEXT_MAX);

  const day = dayOf(now);
  const takeBackKey = randomBytes(24).toString('base64url');
  const stored = await keptContext(input.context);
  const context = stored ? (stored as Prisma.InputJsonValue) : Prisma.JsonNull;
  const outcome = await prisma.$transaction(async (tx) => {
    // One Brick's notes, then one problem, always in that order: two notes of the same Brick never pass the day's count together or
    // keep one reference twice, and two alike notes never start two problems
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`brick-report-bot:${bot.id}`}, 0))`;
    const kept = await tx.brickReportNote.findUnique({ where: { botId_ref: { botId: bot.id, ref: input.ref } }, select: KEPT_SELECT });
    // The same title as the first time, from the operation kept then (GitHub disconnected since must not turn it into "an App")
    if (kept) {
      // Read in this transaction only (no other connection is taken while it holds one). The title it was kept with, so an App renamed,
      // removed or taken by another since never renames the receipt. A note kept before titles were stored: today's title for the same
      // operation, else its problem's title, else Universe's GitHub by its fixed name, else no App name at all
      const title =
        kept.title ??
        (kept.operation === note.operation
          ? note.title
          : (kept.problem?.title ??
            reportTitle({ area: kept.area as ReportArea, operation: kept.operation, failure: kept.failure as ReportFailure }, kept.operation === 'app:github' ? GITHUB_NAMES : new Map())));
      return receiptOf(kept, title, wordsPreview);
    }
    const today = await tx.brickReportNote.count({ where: { botId: bot.id, day } });
    if (today >= NOTES_PER_BRICK_PER_DAY) return { sent: false as const, reason: 'limit' as const };
    const problemKey = { code: input.code ?? '', kind: note.kind, area: note.area, operation: note.operation, failure: note.failure };
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`brick-report-problem:${note.kind}:${note.area}:${note.operation}:${note.failure}`}, 0))`;
    // Delivery, not an attempted send, can reopen a fixed problem.
    const found = await tx.brickReportProblem.findUnique({ where: { kind_area_operation_failure_code: problemKey }, select: { id: true } });
    const problemId = found
      ? found.id
      : (await tx.brickReportProblem.create({ data: { ...problemKey, title: note.title, firstSeenAt: now, lastSeenAt: now }, select: { id: true } })).id;
    const row = await tx.brickReportNote.create({
      data: {
        problemId,
        code: input.code ?? null,
        eventKey: input.code ? randomBytes(16).toString('hex') : null,
        ownerHash,
        botId: bot.id,
        ref: input.ref,
        personKey: input.personKey ? personHash(input.personKey) : null,
        kind: note.kind,
        area: note.area,
        operation: note.operation,
        failure: note.failure,
        title: cutTo(note.title, TITLE_MAX),
        retried: note.retried,
        effect: note.effect,
        context,
        takeBackHash: keyHash(takeBackKey),
        takeBackSealed: encryptApiKey(takeBackKey),
        day,
        createdAt: now,
      },
      select: { id: true },
    });
    return { sent: true as const, id: row.id, takeBackKey, note, ...(wordsPreview ? { wordsPreview } : {}) };
  });
  // The bot server writes the same number, so a report can be followed through both logs
  if (outcome.sent) console.info(`[Brick reports] kept ${referenceOf(outcome.id)}`);
  return outcome;
}

/** The number a person sees on their receipt, and an admin opens a report by. */
export const referenceOf = (id: string) => 'RC-' + createHash('sha256').update(id).digest('hex').slice(0, 8).toUpperCase();

const NOTE_SELECT = {
  id: true,
  takeBackHash: true,
  takenBackAt: true,
  deliveredAt: true,
  createdAt: true,
  reopened: true,
  problemId: true,
  kind: true,
  area: true,
  operation: true,
  failure: true,
  words: true,
} as const;
type NoteRow = Prisma.BrickReportNoteGetPayload<{ select: typeof NOTE_SELECT }>;

/** The note a key opens, or null: compared in constant time, so a wrong key says nothing about the note. */
async function noteFor(id: string, key: string) {
  const row = await prisma.brickReportNote.findUnique({
    where: { id },
    select: NOTE_SELECT,
  });
  const given = Buffer.from(keyHash(key), 'hex');
  const held = row ? Buffer.from(row.takeBackHash, 'hex') : null;
  if (!row || !held || held.length !== given.length || !timingSafeEqual(held, given)) return null;
  return row;
}

/**
 * Empties a note at once (Take it back, or withdrawn when its receipt never reached the chat). Its words, context and person go: the row
 * stays, empty, only so the Brick's count for the day still holds it (and its reference, so the same note sent again answers "taken back"
 * and is not kept again). A problem with no note left goes. A note that took a fixed problem back to New, emptied while no later note holds
 * the problem open, puts it back to Fixed: what was taken back never counts. Emptying twice changes nothing. Says whether it emptied it.
 */
async function emptyNote(row: NoteRow, now: Date, onlyUndelivered = false): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    // The same lock as a new note of this problem: a note arriving now either sees the problem as it is after this, or holds it open itself
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`brick-report-problem:${row.kind}:${row.area}:${row.operation}:${row.failure}`}, 0))`;
    // Only a note not taken back yet: a second tap racing the first changes nothing. Withdrawn as lost: only while still unconfirmed, so a
    // receipt confirmed after the lost notes were listed keeps its note
    const taken = await tx.brickReportNote.updateMany({
      where: { id: row.id, takenBackAt: null, ...(onlyUndelivered ? { deliveredAt: null } : {}) },
      data: { words: '', wordsAt: null, context: Prisma.JsonNull, personKey: null, ownerHash: null, eventKey: null, takenBackAt: now },
    });
    if (taken.count === 0) return false;
    if (!row.problemId) return true;
    // The case's row too: an older Orbit confirms a receipt without the lock above, and the database then marks its note under this one.
    // Taken before the case is read, so that note is counted below instead of the case going back to Fixed over it
    await tx.$queryRaw`SELECT 1 FROM "brick_report_problems" WHERE "id" = ${row.problemId} FOR NO KEY UPDATE`;
    const live = await tx.brickReportNote.findMany({ where: { problemId: row.problemId, takenBackAt: null }, orderBy: { createdAt: 'asc' }, select: { createdAt: true } });
    if (live.length === 0) {
      await tx.brickReportProblem.deleteMany({ where: { id: row.problemId } });
      return true;
    }
    const problem = await tx.brickReportProblem.findUnique({ where: { id: row.problemId }, select: { state: true, reopenedByNote: true } });
    if (!problem) return true;
    // Back to Fixed once no note from after the fix is left, whichever of them goes last: only while it is New because a note came back
    // and nobody moved it by hand since (Working on, Back to New, Fixed again is a person's call, and it stands); so does any note from
    // after the fix still there. Both are read under the lock, never from clocks
    const restore =
      problem.state === 'new' &&
      problem.reopenedByNote &&
      (await tx.brickReportNote.count({ where: { problemId: row.problemId, takenBackAt: null, reopened: true } })) === 0;
    await tx.brickReportProblem.update({
      where: { id: row.problemId },
      data: {
        lastSeenAt: live[live.length - 1].createdAt,
        ...(restore ? { state: 'fixed', cameBack: false, reopenedByNote: false, stateAt: now } : {}),
      },
    });
    return true;
  });
}

export type TakeBackOutcome = { takenBack: true } | { takenBack: false; reason: 'not_found' | 'too_late' };

/**
 * Takes a note back, for anyone in the chat that holds its key, within TAKE_BACK_MS of sending (see emptyNote). Taking it back twice is fine.
 */
export async function takeBackReportNote(id: string, key: string, now: Date = new Date()): Promise<TakeBackOutcome> {
  const row = await noteFor(id, key);
  if (!row) return { takenBack: false, reason: 'not_found' };
  if (row.takenBackAt) return { takenBack: true };
  if (now.getTime() - row.createdAt.getTime() > TAKE_BACK_MS) return { takenBack: false, reason: 'too_late' };
  await emptyNote(row, now);
  return { takenBack: true };
}

// All three receipt paths converge here. The same lock as withdrawal and operator transitions
// makes acceptance, a possible recurrence and eligibility for delivery one atomic change.
async function acceptNote(row: NoteRow, now: Date): Promise<number> {
  if (!row.problemId || row.takenBackAt) return 0;
  // Already delivered. One an older Orbit confirmed after a fix has brought its case back already (the database does it)
  if (row.deliveredAt) return 0;
  const problemId = row.problemId;
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`brick-report-problem:${row.kind}:${row.area}:${row.operation}:${row.failure}`}, 0))`;
    const problem = await tx.brickReportProblem.findUnique({ where: { id: problemId }, select: { state: true, reopenedByNote: true } });
    if (!problem) return 0;
    const reopens = problem.state === 'fixed';
    const accepted = await tx.brickReportNote.updateMany({
      where: { id: row.id, problemId, takenBackAt: null, deliveredAt: null },
      data: { deliveredAt: now, reopened: reopens || problem.reopenedByNote },
    });
    if (!accepted.count) return 0;
    await tx.brickReportProblem.update({
      where: { id: problemId },
      data: { lastSeenAt: row.createdAt, ...(reopens ? { state: 'new', cameBack: true, reopenedByNote: true, stateAt: now, liveAt: null } : {}) },
    });
    return 1;
  });
}

export type WordsOutcome = { added: true; words: string } | { added: false; reason: 'not_found' | 'too_late' | 'taken_back' | 'empty' };

/**
 * Adds the person's own words to a note, when they press Send on the exact words the chat showed them: cleaned again here (the same
 * cleaning the preview had), within TAKE_BACK_MS, with the note's key. Sending again replaces them.
 */
export async function addReportWords(id: string, key: string, words: unknown, now: Date = new Date()): Promise<WordsOutcome> {
  const row = await noteFor(id, key);
  if (!row) return { added: false, reason: 'not_found' };
  if (row.takenBackAt) return { added: false, reason: 'taken_back' };
  if (now.getTime() - row.createdAt.getTime() > TAKE_BACK_MS) return { added: false, reason: 'too_late' };
  const clean = cleanReportText(words, TEXT_MAX);
  if (!clean) return { added: false, reason: 'empty' };
  // The chat holds the key, so its receipt arrived: it is never withdrawn as lost
  await acceptNote(row, now);
  const done = await prisma.brickReportNote.updateMany({ where: { id, takenBackAt: null, deliveredAt: { not: null } }, data: { words: clean, wordsAt: now } });
  return done.count > 0 ? { added: true, words: clean } : { added: false, reason: 'taken_back' };
}

/** The two languages a fix notice can be written in. */
export type ReaderLang = 'ar' | 'en';

/** Arabic readers get Arabic; a reader of any other language gets English, as the screens do; unknown is neither. */
export function readerLang(acceptLanguage: string | null): ReaderLang | undefined {
  const first = /^\s*([a-z]{2,3})(?![a-z])/i.exec(acceptLanguage ?? '')?.[1]?.toLowerCase();
  return first ? (first === 'ar' ? 'ar' : 'en') : undefined;
}

export type NoteStatus = { state: 'live' | 'taken_back'; words: string; canTakeBack: boolean; receipt?: { reference: string; status: string; frequency: string; symptom?: string } } | { state: 'not_found' };

/** What became of a note, for whoever holds its key (another device, a fresh chat): still there or taken back, and the words it holds. */
export async function reportNoteStatus(id: string, key: string, now: Date = new Date(), lang?: ReaderLang): Promise<NoteStatus> {
  const row = await noteFor(id, key);
  if (!row) return { state: 'not_found' };
  if (row.takenBackAt) return { state: 'taken_back', words: '', canTakeBack: false };
  // Kept only on an owner's note, so the notice that it was fixed can be in the language they read it in
  if (lang) {
    await prisma.$executeRaw`
      UPDATE brick_report_notes SET context = (CASE WHEN jsonb_typeof(context) = 'object' THEN context ELSE '{}'::jsonb END) || jsonb_build_object('lang', ${lang}::text)
      WHERE id = ${id} AND taken_back_at IS NULL AND owner_hash IS NOT NULL`;
  }
  // The chat holds the key, so its receipt arrived: it is never withdrawn as lost
  await acceptNote(row, now);
  const active = await prisma.brickReportNote.findFirst({
    where: { id, takenBackAt: null, deliveredAt: { not: null } },
    select: { words: true, code: true, problem: { select: { state: true, _count: { select: { notes: { where: { takenBackAt: null, deliveredAt: { not: null } } } } } } } },
  });
  if (!active?.problem) return { state: 'taken_back', words: '', canTakeBack: false };
  const receipt = {
    reference: referenceOf(id),
    status: active.problem.state,
    ...(active.code && ['stale_job', 'start_failed', 'start_unknown', 'start_expired'].includes(active.code) ? { symptom: active.code } : {}),
    frequency: active.problem._count.notes > 1 ? 'recurring' : 'recorded',
  };
  return { state: 'live', words: active.words, canTakeBack: now.getTime() - row.createdAt.getTime() <= TAKE_BACK_MS, receipt };
}

/** The bot server's word that the chat message carrying these notes' receipts went out: they are never withdrawn as lost. Only its own Brick's. */
export async function confirmReportReceipts(botId: string, ids: string[], now: Date = new Date()): Promise<number> {
  if (ids.length === 0) return 0;
  const pending = await prisma.brickReportNote.findMany({ where: { botId, id: { in: ids }, deliveredAt: null, takenBackAt: null }, select: NOTE_SELECT });
  let accepted = 0;
  for (const row of pending) accepted += await acceptNote(row, now);
  return accepted;
}

/**
 * Withdraws the notes whose receipt never reached their chat within RECEIPT_WAIT_MS, exactly like Take it back: nobody could see them or
 * take them back. Run before the inbox is read, so a lost receipt never counts. Says how many went.
 */
export async function withdrawUndelivered(now: Date = new Date()): Promise<number> {
  const lost = await prisma.brickReportNote.findMany({
    where: { deliveredAt: null, takenBackAt: null, createdAt: { lt: new Date(now.getTime() - RECEIPT_WAIT_MS) } },
    orderBy: { createdAt: 'asc' },
    take: 200,
    select: NOTE_SELECT,
  });
  let gone = 0;
  for (const row of lost) if (await emptyNote(row, now, true)) gone++;
  return gone;
}

/**
 * Empties the words a person sent with notes, for when their account is deleted (nothing in Orbit deletes an account today; whatever does
 * must call this, see lib/bot-privacy.ts). Their notes stay counted, product-only; their person hash is one-way, so it is recomputed here.
 * Takes the account's User.uuid (the game's id the hash was made from, `person:<uuid>`), never User.id: with User.id nothing matches.
 */
export async function forgetReportWordsOf(userUuid: string): Promise<number> {
  const done = await prisma.brickReportNote.updateMany({ where: { personKey: personHash(`person:${userUuid}`), words: { not: '' } }, data: { words: '', wordsAt: null } });
  return done.count;
}

// ---------------------------------------------------------------- the inbox

export type Level = 'high' | 'medium' | 'low';

export interface Reason {
  /** What earned the points, in words for the screen ("9 Bricks", "Stopped the work"). */
  label: string;
  points: number;
}

export interface ProblemRow {
  code: string | null;
  failure: string;
  events: number;
  retried: number;
  ownKeys: number;
  knownKeys: number;
  trend: number[];
  version: string | null;
  /** The version of its first report, and whether that is the newest any report names, when there has been an older one. */
  firstVersion: string | null;
  startedInNewest: boolean;
  issue: string | null;
  release: string | null;
  live: boolean;
  /** When the problem got its current state: Mark fixed sends it back, so it only applies to the working state the operator read. */
  stateAt: string | null;
  id: string;
  kind: ReportKind;
  area: ReportArea;
  /** Closed tool, with catalog entries mapped to app. */
  operation: string;
  /** What the problem is kept under: the tool, or `app:<key>` for an App Universe knows by a public name. */
  operationKey: string;
  /** That App's public name; null for anything else. Shown on this page only, never in a draft or a diagnostic. */
  appName: string | null;
  title: string;
  state: ReportState;
  cameBack: boolean;
  bricks: number;
  people: number;
  times: number;
  thisWeek: number;
  lastWeek: number;
  rising: boolean;
  stoppedWork: boolean;
  score: number;
  level: Level;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface Inbox {
  state: ReportTab;
  counts: Record<ReportTab, number>;
  problems: ProblemRow[];
}

const HIGH_FROM = 25;
const MEDIUM_FROM = 12;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The priority of a problem and why, from its counts: 3 a Brick, 2 a person, 5 if it stopped the work, 3 if rising, 6 if it came back.
 * One person can't make a problem High alone: Bricks of one owner count once (`owners`, never shown), and guests, whose id is cheap to
 * change, count 1 each and 2 at most.
 */
export function priorityOf(counts: {
  bricks: number;
  owners?: number;
  people: number;
  guests?: number;
  stoppedWork: boolean;
  thisWeek: number;
  lastWeek: number;
  cameBack: boolean;
}): {
  score: number;
  level: Level;
  rising: boolean;
  reasons: Reason[];
} {
  // Half again more than last week, and last week had some: a problem first seen this week is new, not rising
  const rising = counts.lastWeek > 0 && counts.thisWeek >= counts.lastWeek * 1.5;
  const reasons: Reason[] = [];
  if (counts.stoppedWork) reasons.push({ label: 'Stopped the work', points: 5 });
  const guests = Math.min(counts.guests ?? 0, counts.people);
  if (counts.bricks > 0) reasons.push({ label: plural(counts.bricks, 'Brick', 'Bricks'), points: 3 * Math.min(counts.bricks, counts.owners ?? counts.bricks) });
  if (counts.people > 0) reasons.push({ label: plural(counts.people, 'person', 'people'), points: 2 * (counts.people - guests) + Math.min(guests, 2) });
  if (rising) reasons.push({ label: `${counts.thisWeek} this week, ${counts.lastWeek} last week`, points: 3 });
  if (counts.cameBack) reasons.push({ label: 'Came back after a fix', points: 6 });
  const score = reasons.reduce((sum, reason) => sum + reason.points, 0);
  return { score, level: score >= HIGH_FROM ? 'high' : score >= MEDIUM_FROM ? 'medium' : 'low', rising, reasons };
}

type CountRow = {
  code: string;
  failure: string;
  events: number;
  retries: number;
  own_keys: number;
  known_keys: number;
  days: Date[];
  version: string | null;
  first_version: string | null;
  issue: string | null;
  release: string | null;
  live_at: Date | null;
  state_at: Date | null;
  id: string;
  kind: string;
  area: string;
  operation: string;
  title: string;
  state: string;
  came_back: boolean;
  first_seen_at: Date;
  last_seen_at: Date;
  bricks: number;
  owners: number;
  people: number;
  guests: number;
  times: number;
  this_week: number;
  last_week: number;
  stopped: boolean;
};

/** Every problem with at least one note not taken back, with its counts. A note from a deleted Brick still counts, as one Brick for all of them. */
async function countedProblems(where: Prisma.Sql, now: Date): Promise<CountRow[]> {
  const weekAgo = new Date(now.getTime() - WEEK);
  const twoWeeksAgo = new Date(now.getTime() - 2 * WEEK);
  return prisma.$queryRaw<CountRow[]>(Prisma.sql`
    SELECT p.id, p.kind, p.area, p.operation, p.title, p.state, p.came_back, p.code, p.failure, p.issue, p.release, p.live_at, p.state_at,
      MIN(n.created_at) AS first_seen_at, MAX(n.created_at) AS last_seen_at,
      COUNT(n.sentry_event_id)::int AS events,
      COUNT(*) FILTER (WHERE n.retried)::int AS retries,
      COUNT(*) FILTER (WHERE n.context->>'ownKey' = 'true')::int AS own_keys,
      COUNT(*) FILTER (WHERE n.context->>'ownKey' IN ('true','false'))::int AS known_keys,
      ARRAY_AGG(n.day) FILTER (WHERE n.day >= ${dayOf(twoWeeksAgo)}) AS days,
      (ARRAY_AGG(n.context->>'gameVersion' ORDER BY n.created_at DESC))[1] AS version,
      (ARRAY_AGG(n.context->>'gameVersion' ORDER BY n.created_at) FILTER (WHERE n.context->>'gameVersion' IS NOT NULL))[1] AS first_version,
      ((COUNT(DISTINCT n.bot_id)) + (CASE WHEN BOOL_OR(n.bot_id IS NULL) THEN 1 ELSE 0 END))::int AS bricks,
      (COUNT(DISTINCT COALESCE(b.owner_id, n.bot_id, '')))::int AS owners,
      (COUNT(DISTINCT n.person_key))::int AS people,
      (COUNT(DISTINCT n.person_key) FILTER (WHERE n.person_key LIKE 'g:%'))::int AS guests,
      (COUNT(*))::int AS times,
      (COUNT(*) FILTER (WHERE n.created_at >= ${weekAgo}))::int AS this_week,
      (COUNT(*) FILTER (WHERE n.created_at >= ${twoWeeksAgo} AND n.created_at < ${weekAgo}))::int AS last_week,
      COALESCE(BOOL_OR(n.effect = 'stopped'), FALSE) AS stopped
    FROM brick_report_problems p JOIN brick_report_notes n ON n.problem_id = p.id AND n.taken_back_at IS NULL AND n.delivered_at IS NOT NULL
      LEFT JOIN bots b ON b.id = n.bot_id
    WHERE ${where}
    GROUP BY p.id`);
}

const countsOf = (row: CountRow) =>
  priorityOf({
    bricks: row.bricks,
    owners: row.owners,
    people: row.people,
    guests: row.guests,
    stoppedWork: row.stopped,
    thisWeek: row.this_week,
    lastWeek: row.last_week,
    cameBack: row.came_back,
  });

/** One App's public name, for a fix notice; null when no list knows it. */
export async function publicAppName(operation: string): Promise<string | null> {
  if (!operation.startsWith('app:')) return null;
  return (await appNamesOf([{ operation }])).get(operation.slice(4)) ?? null;
}

/** The public names of the Apps these problems are kept under. A list that can't be read leaves them unnamed: the inbox still opens. */
async function appNamesOf(rows: Array<{ operation: string }>): Promise<Map<string, string>> {
  const keys = [...new Set(rows.filter((row) => row.operation.startsWith('app:')).map((row) => row.operation.slice(4)))];
  const names = new Map<string, string>();
  if (keys.length === 0) return names;
  if (keys.includes('github')) names.set('github', 'GitHub');
  try {
    for (const entry of await prisma.appCatalogEntry.findMany({ where: { key: { in: keys } }, select: { key: true, name: true } })) names.set(entry.key, cutName(entry.name));
    const rest = keys.filter((key) => !names.has(key) && isAppKey(key));
    if (rest.length > 0) for (const [key, name] of await namesOf(rest)) names.set(key, cutName(name));
  } catch {
    console.error('[Brick reports] Could not name the Apps');
  }
  return names;
}

/** The event in Sentry: searching an event's id in Sentry's issue list opens that event. */
const eventUrl = (eventId: string) => `https://${process.env.SENTRY_ORG || 'bawes-co'}.sentry.io/issues/?query=${eventId}`;

const versionOf = (version: string | null | undefined) => (version && VERSION.test(version) ? version : null);

/** Marks the problems first reported in the newest version any report names, once there has been an older one to tell it from. */
async function markNewest(rows: ProblemRow[]): Promise<ProblemRow[]> {
  const found = await prisma.$queryRaw<{ version: string | null }[]>(Prisma.sql`
    SELECT DISTINCT context->>'gameVersion' AS version FROM brick_report_notes WHERE taken_back_at IS NULL AND delivered_at IS NOT NULL`);
  const versions = found.map((row) => versionOf(row.version)).filter((version): version is string => !!version);
  const newest = versions.reduce<string | null>((best, version) => (best && versionAtLeast(best, version) ? best : version), null);
  if (!newest || versions.every((version) => versionAtLeast(version, newest))) return rows;
  return rows.map((row) => ({ ...row, startedInNewest: !!row.firstVersion && versionAtLeast(row.firstVersion, newest) }));
}

function rowOf(row: CountRow, now: Date, appNames: ReadonlyMap<string, string>): ProblemRow {
  const priority = countsOf(row);
  return {
    id: row.id,
    failure: row.failure,
    code: reasonsFor(row.operation, row.failure).includes(row.code) ? row.code : null,
    events: row.events,
    retried: row.retries,
    ownKeys: row.own_keys,
    knownKeys: row.known_keys,
    version: versionOf(row.version),
    firstVersion: versionOf(row.first_version),
    startedInNewest: false,
    issue: row.issue,
    release: row.release,
    live: !!row.live_at,
    stateAt: row.state_at?.toISOString() ?? null,
    trend: Array.from({ length: (2 * WEEK) / DAY }, (_, index) => {
      const day = dayOf(now).getTime() - (2 * WEEK - DAY) + index * DAY;
      return (row.days ?? []).filter((date) => date.getTime() === day).length;
    }),
    kind: row.kind as ReportKind,
    area: row.area as ReportArea,
    operation: reportTool(row.operation),
    operationKey: row.operation.startsWith('app:') ? row.operation : reportTool(row.operation),
    appName: row.operation.startsWith('app:') ? (appNames.get(row.operation.slice(4)) ?? null) : null,
    title: row.code && reasonsFor(row.operation, row.failure).includes(row.code)
      ? reportTool(row.operation) + ' · ' + row.code
      : reportTitle({ operation: row.operation.startsWith('app:') ? row.operation : reportTool(row.operation), area: row.area as ReportArea, failure: row.failure as ReportFailure }, appNames),
    state: row.state as ReportState,
    cameBack: row.came_back,
    bricks: row.bricks,
    people: row.people,
    times: row.times,
    thisWeek: row.this_week,
    lastWeek: row.last_week,
    rising: priority.rising,
    stoppedWork: row.stopped,
    score: priority.score,
    level: priority.level,
    firstSeenAt: row.first_seen_at.toISOString(),
    lastSeenAt: row.last_seen_at.toISOString(),
  };
}

/** One tab of the inbox, stopped work first, then the most recently seen, and how many problems each tab holds. */
export async function reportInbox(state: ReportTab, now: Date = new Date()): Promise<Inbox> {
  await withdrawUndelivered(now);
  const counted = await countedProblems(Prisma.sql`TRUE`, now);
  const appNames = await appNamesOf(counted);
  const rows = counted.map((row) => rowOf(row, now, appNames));
  const tabOf = (row: ProblemRow) => (row.state === 'not_a_problem' ? 'fixed' : row.state);
  const counts: Record<ReportTab, number> = { new: 0, working: 0, fixed: 0 };
  for (const row of rows) if (tabOf(row) in counts) counts[tabOf(row)] += 1;
  const problems = await markNewest(rows.filter((row) => tabOf(row) === state).sort((a, b) => Number(b.stoppedWork) - Number(a.stoppedWork) || b.lastSeenAt.localeCompare(a.lastSeenAt) || b.times - a.times));
  return { state, counts, problems };
}

export interface ProblemDetail extends ProblemRow {
  reasons: Reason[];
  occurrences: (ReportFacts & { code: string | null; eventId: string | null; eventUrl: string | null })[];
  withWords: number;
}

/** Operator detail never reads sample words. */
export async function reportProblem(id: string, now: Date = new Date()): Promise<ProblemDetail | null> {
  await withdrawUndelivered(now);
  const [row] = await countedProblems(Prisma.sql`p.id = ${id}`, now);
  if (!row) return null;
  const base = rowOf(row, now, await appNamesOf([row]));
  const where = { problemId: id, takenBackAt: null, deliveredAt: { not: null } };
  const [notes, withWords] = await Promise.all([
    prisma.brickReportNote.findMany({ where, orderBy: { createdAt: 'desc' }, select: { id: true, createdAt: true, context: true, retried: true, sentryEventId: true } }),
    prisma.brickReportNote.count({ where: { ...where, words: { not: '' } } }),
  ]);
  const occurrences = notes.map((note) => {
    const context = (note.context ?? {}) as NoteContext;
    return {
      reference: referenceOf(note.id),
      hour: note.createdAt.toISOString().slice(0, 13),
      version: versionOf(context.gameVersion),
      model: context.model ?? null,
      ownKey: context.ownKey ?? null,
      reply: context.reply ?? null,
      ai: context.ai ?? null,
      run: context.run ?? null,
      retried: note.retried,
      code: base.code,
      eventId: note.sentryEventId && EVENT_KEY.test(note.sentryEventId) ? note.sentryEventId : null,
      eventUrl: note.sentryEventId && EVENT_KEY.test(note.sentryEventId) ? eventUrl(note.sentryEventId) : null,
    };
  });
  const [marked] = await markNewest([base]);
  return { ...marked, reasons: countsOf(row).reasons, occurrences, withWords };
}

/** The number as an admin may type or paste it: with or without RC- or #, in any case. */
const NUMBER = /^\s*#?\s*(?:RC-?)?([0-9a-f]{8})\s*$/i;

/** One report by its number, with its problem. Null alike for a number nobody has, one taken back and one never delivered. */
export async function reportByNumber(typed: string, now: Date = new Date()): Promise<{ problem: ProblemDetail; report: ProblemDetail['occurrences'][number] } | null> {
  const hex = NUMBER.exec(typed)?.[1]?.toLowerCase();
  if (!hex) return null;
  await withdrawUndelivered(now);
  const [found] = await prisma.$queryRaw<{ problem_id: string }[]>(Prisma.sql`
    SELECT problem_id FROM brick_report_notes
    WHERE taken_back_at IS NULL AND delivered_at IS NOT NULL AND left(encode(sha256(convert_to(id::text, 'UTF8')), 'hex'), 8) = ${hex}
    ORDER BY created_at DESC LIMIT 1`);
  if (!found) return null;
  const problem = await reportProblem(found.problem_id, now);
  const report = problem?.occurrences.find((one) => one.reference === 'RC-' + hex.toUpperCase());
  return problem && report ? { problem, report } : null;
}

/**
 * Moves a problem to another tab. Moving it to Fixed clears "came back": a note after that marks it again. Not a problem closes one that
 * works as meant, from New or Working on; later notes are counted but don't bring it back. Back to New undoes it.
 */
export async function setReportState(
  id: string,
  state: ReportState,
  now: Date = new Date(),
  evidence?: { issue?: string; release?: string; /** The working state the operator reviewed (ProblemRow.stateAt): Mark fixed applies to that and no other. */ since?: Date },
  /** A case from before the cases of this change (no code): it moves as it always did, from any tab to any tab, with no issue or release needed. */
  earlier = false,
): Promise<boolean> {
  if (!earlier && state === 'working' && !evidence?.issue) return false;
  if (!earlier && state === 'fixed' && (!evidence?.release || !VERSION.test(evidence.release) || !evidence.since)) return false;
  if (earlier && evidence?.release !== undefined && !VERSION.test(evidence.release)) return false;
  const problem = await prisma.brickReportProblem.findUnique({ where: { id }, select: { kind: true, area: true, operation: true, failure: true } });
  if (!problem) return false;
  return prisma.$transaction(async (tx) => {
    // The same lock as a new note and Take it back of this problem: a move by hand never lands between their read and their write
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`brick-report-problem:${problem.kind}:${problem.area}:${problem.operation}:${problem.failure}`}, 0))`;
    const moved = await tx.brickReportProblem.updateMany({
      where: {
        id,
        notes: { some: { takenBackAt: null, deliveredAt: { not: null } } },
        // An earlier case keeps today's moves (New to Fixed, and Working on to Fixed with no issue); a case of this change needs the steps and the issue
        ...(state === 'not_a_problem'
          ? { state: { in: ['new', 'working'] }, ...(earlier ? { code: '' } : {}) }
          : earlier ? { code: '' } : state === 'working' ? { state: 'new' } : state === 'fixed' ? { state: 'working', issue: { not: null }, stateAt: evidence?.since } : {}),
      },
      // A move by hand is a person's call: taking notes back no longer puts it back to Fixed
      data: { state, stateAt: now, issue: earlier ? undefined : evidence?.issue, release: evidence?.release ?? null, liveAt: null, reopenedByNote: false, ...(state === 'fixed' || state === 'not_a_problem' ? { cameBack: false } : {}) },
    });
    // Marked fixed: every note it holds now is from before this fix, so only notes that come after it can take it back to New and hold it
    if (moved.count > 0 && (state === 'fixed' || state === 'not_a_problem')) await tx.brickReportNote.updateMany({ where: { problemId: id, reopened: true }, data: { reopened: false } });
    return moved.count > 0;
  });
}
