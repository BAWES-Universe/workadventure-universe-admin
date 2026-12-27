import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { brickOf } from '@/lib/computer';
import { lockPeople, rememberingOf } from '@/lib/bot-memory-person';
import { checkFileById, checkFileByNumber, numberOfRef, type Checked, type FileRefusal } from '@/lib/computer-job-files';

/**
 * A long review of one chat file, kept so it can show how far it got and carry on without reading again (file reading, step 8; approved mock of 6 Dec).
 *
 * Found, read and reviewed are told apart in the record itself: `found` is how many files the reviewed file holds, `readHere` how many of them the Brick can read, `reviewed` how many it has
 * really gone through. A review is `finished` only when every file it can read is reviewed (and says which ones it could not read); anything else is `stopped` with a reason, never "done".
 *
 * Who may do what: only the person's own file, sent to this Brick in their direct chat (the same test the computer copy uses, `checkFileByNumber`), and only their own reviews.
 * Only the Brick's OWNER keeps reviews on it, and only from their direct chat with it (`reviewGate`). Notes live with the file: there is no timer on them (how long a person's files are kept is not decided here).
 * What is stored: names of the files inside, a state for each, and ONE short note per file (`NOTE_CHARS`). The notes are the person's own material: nothing but the review itself reads them,
 * they are never sent anywhere else or put in a log, and they go with the file (Forget, removing the file) and with the Brick (cascading foreign keys). The bounds below are technical, not a policy.
 */

/** The most files one review holds: the reader lists up to 1,000 entries of a zip, a review is of the first 200 of them (a technical bound on what is stored, 200 x 600 characters is about 120 KB at most). */
export const REVIEW_MAX_ITEMS = 200;
/** One note per file, about a short paragraph. */
export const NOTE_CHARS = 600;
/** The most problems counted for one file. */
export const FINDINGS_MAX = 99;
/** The most problems listed with their place for one file: 25, the number of fields a Discord embed takes. A file with more is still counted in `findings`. */
export const PROBLEMS_PER_FILE = 25;
/** One problem in words: 150 characters, the limit of a Slack header block. */
export const PROBLEM_CHARS = 150;
/** The highest page and tab number taken (a technical bound: a file of this size cannot be uploaded). */
export const PAGE_MAX = 100_000;
export const TAB_MAX = 1_000;

export const STOP_REASONS = ['you_stopped', 'allowance', 'connection', 'no_progress', 'unfinished', 'file_changed'] as const;
export type StopReason = (typeof STOP_REASONS)[number];
export const UNREADABLE_REASONS = ['locked', 'old_format', 'too_big', 'damaged', 'other'] as const;
export type UnreadableReason = (typeof UNREADABLE_REASONS)[number];

export type ReviewRefusal = FileRefusal | 'not_owner' | 'bad_input' | 'too_many' | 'not_found' | 'not_running' | 'unknown_item' | 'forgetting';

/** Where a review call says it comes from: the game says `dm` only for the person's own direct chat with this Brick (as a computer job's start does). */
export const reviewOriginSchema = z.object({ kind: z.literal('dm'), ref: z.string().min(1).max(255) }).strict();

/**
 * Who may keep or read a review at all, before anything is looked at: only the OWNER of the Brick (a stranger who sends a file to someone else's Brick in a chat never starts a review there, as they never start a
 * computer job there), and only from the person's direct chat with it (Orbit cannot see the chat, so the game says it, and the notes are never read out where others could hear). Null: allowed.
 */
export async function reviewGate(botId: string, personId: string, origin: unknown): Promise<'not_owner' | 'file_not_dm' | null> {
  if (!(await brickOf(botId, personId))) return 'not_owner';
  return reviewOriginSchema.safeParse(origin).success ? null : 'file_not_dm';
}

// Control characters, line separators, zero-width characters, direction marks (LRM/RLM/Arabic letter mark, embeddings and isolates) and the byte-order mark: none of them belongs in a name or note a person reads
const CONTROLS = new RegExp('[\\u0000-\\u001f\\u007f' + [0x061c, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2028, 0x2029, 0xfeff].map((code) => String.fromCharCode(code)).join('') + String.fromCharCode(0x202a) + '-' + String.fromCharCode(0x202e) + String.fromCharCode(0x2066) + '-' + String.fromCharCode(0x2069) + ']', 'g');

// Half of a surrogate pair (text cut in the middle of an emoji) is not text: Postgres refuses the whole write for one
const LONE_SURROGATES = /\p{Surrogate}/gu;

/** A name inside the reviewed file, as it is kept: its path with plain separators, no control character or direction mark, one line, at most 255 characters. */
export function itemNameOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.replace(/\\/g, '/').replace(LONE_SURROGATES, '').replace(CONTROLS, ' ').replace(/\s+/g, ' ').trim();
  if (!name || name.length > 255) return null;
  return name;
}

/**
 * What says "this member of the file", apart from the name that is shown: the hash of the name exactly as the Brick listed it. Two names that read alike once cleaned (`a  b.txt` and `a b.txt`) are two members, so one is never
 * dropped for the other, and a note for one is never kept on the other. The hash is of the name only (the name itself is kept, cleaned, beside it).
 */
export const memberKeyOf = (raw: string): string => createHash('sha256').update(raw, 'utf8').digest('hex');

/** A note as it is kept: one short paragraph of plain text (line breaks become spaces), cut at a whole character. */
export function noteOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(LONE_SURROGATES, '').replace(CONTROLS, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return [...text].slice(0, NOTE_CHARS).join('');
}

/** What says "the same file you sent": its id, name, size and where it is kept. A file that was replaced under the same number reads differently. */
export function signatureOf(file: { id: string; name: string; bytes: number; store: { bucket: string; fileId: string } | { url: string } | null }): string {
  const store = file.store ? ('bucket' in file.store ? `b:${file.store.bucket}/${file.store.fileId}` : `u:${file.store.url}`) : '-';
  return createHash('sha256').update(`${file.id}|${file.name}|${file.bytes}|${store}`).digest('hex');
}

/** One problem found in a file, and where it is when the Brick knows: a page (PDF) or a tab (spreadsheet), counted from 1. */
export interface ReviewProblem {
  text: string;
  page: number | null;
  tab: number | null;
  /** Read on the Brick's computer, not in the chat. */
  onComputer: boolean;
}

export interface ReviewItemView {
  name: string;
  state: 'pending' | 'reviewed' | 'unreadable';
  reason: UnreadableReason | null;
  note: string | null;
  findings: number;
  problems: ReviewProblem[];
}

export interface ReviewView {
  id: string;
  title: string;
  file: { ref: string; name: string; bytes: number };
  status: 'running' | 'finished' | 'stopped';
  stopReason: StopReason | null;
  /** The three numbers, never one for another: how many files, how many it can read, how many it has really gone through. */
  found: number;
  readHere: number;
  reviewed: number;
  /** The files it can read and has not reviewed yet, in order. */
  notYet: string[];
  /** The files it cannot read, and why. */
  cantRead: Array<{ name: string; reason: UnreadableReason }>;
  findings: number;
  items: ReviewItemView[];
}

const placeOf = (value: unknown, max: number): number | null => (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max ? value : null);

/** The problems of one file as they are kept: a short line each, with a place only when it is a real number. Null when the list is not one. */
export function problemsOf(value: unknown): ReviewProblem[] | null {
  if (!Array.isArray(value) || value.length > FINDINGS_MAX) return null;
  const out: ReviewProblem[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') return null;
    const row = raw as Record<string, unknown>;
    const whole = noteOf(row.text);
    if (!whole) return null;
    if (out.length < PROBLEMS_PER_FILE) out.push({ text: [...whole].slice(0, PROBLEM_CHARS).join(''), page: placeOf(row.page, PAGE_MAX), tab: placeOf(row.tab, TAB_MAX), onComputer: row.onComputer === true });
  }
  return out;
}

type ItemRow = { ordinal: number; name: string; state: string; reason: string | null; note: string | null; findings: number; problems: unknown };
type ReviewRow = { id: string; title: string; fileName: string; fileBytes: number; status: string; stopReason: string | null; items: ItemRow[] };

function viewOf(row: ReviewRow, number: number): ReviewView {
  const items = [...row.items].sort((a, b) => a.ordinal - b.ordinal);
  const views: ReviewItemView[] = items.map((item) => ({
    name: item.name,
    state: item.state === 'reviewed' ? 'reviewed' : item.state === 'unreadable' ? 'unreadable' : 'pending',
    reason: item.state === 'unreadable' ? ((UNREADABLE_REASONS as readonly string[]).includes(item.reason ?? '') ? (item.reason as UnreadableReason) : 'other') : null,
    note: item.note,
    findings: item.findings,
    problems: problemsOf(item.problems) ?? [],
  }));
  return {
    id: row.id,
    title: row.title,
    file: { ref: `f${number}`, name: row.fileName, bytes: row.fileBytes },
    status: row.status === 'finished' ? 'finished' : row.status === 'stopped' ? 'stopped' : 'running',
    stopReason: (STOP_REASONS as readonly string[]).includes(row.stopReason ?? '') ? (row.stopReason as StopReason) : null,
    found: views.length,
    readHere: views.filter((v) => v.state !== 'unreadable').length,
    reviewed: views.filter((v) => v.state === 'reviewed').length,
    notYet: views.filter((v) => v.state === 'pending').map((v) => v.name),
    cantRead: views.filter((v) => v.state === 'unreadable').map((v) => ({ name: v.name, reason: v.reason ?? 'other' })),
    findings: views.reduce((sum, v) => sum + v.findings, 0),
    items: views,
  };
}

const INCLUDE = { items: true } as const;

export interface MemberInput {
  name: string;
  /** Left out: to review. `unreadable`: the Brick cannot read it here, with why. */
  state?: 'pending' | 'unreadable';
  reason?: UnreadableReason;
}

type Member = { key: string; name: string; state: 'pending' | 'unreadable'; reason: UnreadableReason | null };

function membersOf(members: unknown): Member[] | 'bad_input' | 'too_many' {
  if (!Array.isArray(members) || members.length < 1) return 'bad_input';
  const seen = new Set<string>();
  const out: Member[] = [];
  for (const raw of members) {
    if (!raw || typeof raw !== 'object') return 'bad_input';
    const row = raw as Record<string, unknown>;
    const name = itemNameOf(row.name);
    if (!name) return 'bad_input';
    const state = row.state === undefined || row.state === 'pending' ? 'pending' : row.state === 'unreadable' ? 'unreadable' : null;
    if (!state) return 'bad_input';
    const reason = state === 'unreadable' ? ((UNREADABLE_REASONS as readonly string[]).includes(String(row.reason)) ? (row.reason as UnreadableReason) : 'other') : null;
    // The same name listed twice (exactly) is one member; names that only read alike once cleaned are two
    const key = memberKeyOf(row.name as string);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key, name, state, reason });
  }
  return out.length > REVIEW_MAX_ITEMS ? 'too_many' : out;
}

export type Begun = { ok: true; resumed: boolean; review: ReviewView; skippedAlreadyReviewed: number } | { ok: false; reason: ReviewRefusal };

/**
 * Begin the review of a file, or carry on the one that was stopped. The file is read from Orbit's own record: only which one (its short id) comes from the game.
 * A review that was stopped, or still running (the Brick came back), of the SAME file (same signature) is carried on: its notes stay, its reviewed files are not asked again, and new names the
 * Brick lists are added. A file that was replaced since is another file: the old review and its notes are removed and a new one begins. A finished review is replaced by a new one (the person asked again).
 */
export async function beginReview(botId: string, personId: string, ref: unknown, input: { title: unknown; members: unknown }, now: Date = new Date()): Promise<Begun> {
  const number = numberOfRef(ref);
  if (number === null) return { ok: false, reason: 'bad_input' };
  const title = typeof input.title === 'string' ? input.title.replace(CONTROLS, ' ').replace(/\s+/g, ' ').trim().slice(0, 120).replace(LONE_SURROGATES, '') : '';
  if (!title) return { ok: false, reason: 'bad_input' };
  const members = membersOf(input.members);
  if (members === 'bad_input' || members === 'too_many') return { ok: false, reason: members };
  const checked: Checked = await checkFileByNumber(botId, personId, number, now);
  if (!checked.ok) return { ok: false, reason: checked.reason };
  const file = checked.file;
  const sig = signatureOf(file);
  const who = await rememberingOf(personId);
  return prisma.$transaction(async (tx) => {
    // The person's own Forget takes this same lock (by every name the bot server knows them by): a review that is made now is either before it (and the Forget takes it out), or after it
    await lockPeople(tx, botId, who?.refs ?? []);
    // A Forget that the bot server has not reported dropping yet is still going on: nothing is begun under it (the Brick has not forgotten the person yet, and what it would keep now is what they asked to be forgotten).
    // Once it is reported, a review the person asks for again is a new one
    if (who && (await tx.botMemoryForget.count({ where: { botId, OR: [{ userUuid: null }, { userUuid: { in: [...who.refs, ...(who.address ? [who.address] : [])] } }] } })) > 0) return { ok: false as const, reason: 'forgetting' as const };
    // One review of one file at a time: whoever holds the file's row decides
    await tx.$queryRaw`SELECT id FROM bot_files WHERE id = ${file.id} FOR UPDATE`;
    let before = await tx.fileReview.findFirst({ where: { botId, personId, botFileId: file.id }, orderBy: { createdAt: 'desc' }, include: INCLUDE });
    // The review's own row too, and its members read AFTER that: an end of it (which takes the row first) cannot count the members and write `finished` while this adds more
    if (before) {
      await tx.$queryRaw`SELECT id FROM file_reviews WHERE id = ${before.id} FOR UPDATE`;
      before = await tx.fileReview.findFirst({ where: { id: before.id }, include: INCLUDE });
    }
    if (before && before.fileSig === sig && before.status !== 'finished') {
      // Carry on: the same file, so its notes stay and nothing reviewed is read again
      // A member is the row whose key is the hash of the name as it was listed. A row made before that (`legacyKey`) holds the hash of its CLEANED name, and is reconciled on its own below: never by the exact-name pass,
      // which would hand its note to whichever spelling happens to be hashed the same
      // A row marked `legacyKey` whose key is NOT the hash of its own stored (cleaned) name was made between the two key rules (its key is the hash of the name as listed): it is matched by the exact name like any new row, never reconciled as an old one
      const cleanKeyed = (item: { legacyKey: boolean; key: string; name: string }) => item.legacyKey && item.key === memberKeyOf(item.name);
      const exact = new Set(before.items.filter((item) => !cleanKeyed(item)).map((item) => item.key));
      const unmatched = members.filter((member) => !exact.has(member.key));
      const binds: Array<{ id: string; key: string }> = [];
      const dropped: string[] = [];
      const taken = new Set<string>();
      for (const legacy of before.items.filter(cleanKeyed)) {
        // The listed names that read as this row's name once cleaned (its own spelling is not kept)
        const alike = unmatched.filter((member) => memberKeyOf(member.name) === legacy.key);
        if (alike.length === 1) {
          // Only one spelling can be the row: it is that member from now on (its exact-name key is saved, so a later list with another spelling cannot move the note)
          binds.push({ id: legacy.id, key: alike[0].key });
          taken.add(alike[0].key);
        } else if (alike.length > 1) {
          // More than one spelling reads so and the row's own is not known: its note is no member's. The row is taken out and each of those members is to be reviewed
          dropped.push(legacy.id);
        }
      }
      const fresh = unmatched.filter((member) => !taken.has(member.key));
      // Never left out without saying so: a list that would pass the cap is refused as a fresh one is (found would otherwise undercount)
      if (before.items.length - dropped.length + fresh.length > REVIEW_MAX_ITEMS) return { ok: false as const, reason: 'too_many' as const };
      for (const bind of binds) await tx.fileReviewItem.update({ where: { id: bind.id }, data: { key: bind.key, legacyKey: false } });
      if (dropped.length) await tx.fileReviewItem.deleteMany({ where: { id: { in: dropped } } });
      if (fresh.length) {
        const next = before.items.reduce((most, item) => Math.max(most, item.ordinal), -1) + 1;
        await tx.fileReviewItem.createMany({ data: fresh.map((member, index) => ({ reviewId: before.id, ordinal: next + index, key: member.key, name: member.name, state: member.state, reason: member.reason })) });
      }
      const row = await tx.fileReview.update({ where: { id: before.id }, data: { status: 'running', stopReason: null, updatedAt: now }, include: INCLUDE });
      return { ok: true as const, resumed: true, review: viewOf(row, number), skippedAlreadyReviewed: row.items.filter((item) => item.state === 'reviewed').length };
    }
    // Another file under the same number, a finished review, or none: the old record (and its notes) goes
    if (before) await tx.fileReview.deleteMany({ where: { botId, personId, botFileId: file.id } });
    const row = await tx.fileReview.create({
      data: {
        botId,
        personId,
        botFileId: file.id,
        fileName: file.name,
        fileBytes: file.bytes,
        fileSig: sig,
        title,
        updatedAt: now,
        items: { create: members.map((member, index) => ({ ordinal: index, key: member.key, name: member.name, state: member.state, reason: member.reason })) },
      },
      include: INCLUDE,
    });
    return { ok: true as const, resumed: false, review: viewOf(row, number), skippedAlreadyReviewed: 0 };
  });
}

export type Recorded = { ok: true; review: ReviewView } | { ok: false; reason: ReviewRefusal };

/**
 * One file of the review has been gone through (or turned out not to be readable). Only a running review of this person's on this Brick, and only a name the review listed:
 * a name the Brick makes up is refused, so "reviewed 6 of 10" is only ever about files that were promised.
 */
export async function recordItem(
  botId: string,
  personId: string,
  reviewId: string,
  input: { name: unknown; state: unknown; reason?: unknown; note?: unknown; findings?: unknown; problems?: unknown },
  now: Date = new Date()
): Promise<Recorded> {
  const name = itemNameOf(input.name);
  if (!name || typeof input.name !== 'string' || (input.state !== 'reviewed' && input.state !== 'unreadable')) return { ok: false, reason: 'bad_input' };
  const rawName = input.name;
  const findings = input.findings === undefined ? 0 : typeof input.findings === 'number' && Number.isInteger(input.findings) && input.findings >= 0 && input.findings <= FINDINGS_MAX ? input.findings : -1;
  if (findings < 0) return { ok: false, reason: 'bad_input' };
  const problems = input.problems === undefined ? [] : problemsOf(input.problems);
  if (problems === null) return { ok: false, reason: 'bad_input' };
  // Never fewer than the problems listed: the card's count and its list say the same
  const counted = Math.max(findings, Array.isArray(input.problems) ? input.problems.length : 0);
  const note = input.note === undefined || input.note === null || input.note === '' ? null : noteOf(input.note);
  if (input.note !== undefined && input.note !== null && input.note !== '' && note === null) return { ok: false, reason: 'bad_input' };
  const reason = input.state === 'unreadable' ? ((UNREADABLE_REASONS as readonly string[]).includes(String(input.reason)) ? (input.reason as UnreadableReason) : 'other') : null;
  return prisma.$transaction(async (tx) => {
    // The review's row first (the same lock an end of it and a carrying on take), then everything about it is read
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM file_reviews WHERE id = ${reviewId} AND bot_id = ${botId} AND person_id = ${personId} FOR UPDATE`;
    if (locked.length === 0) return { ok: false as const, reason: 'not_found' as const };
    const review = await tx.fileReview.findFirst({ where: { id: reviewId, botId, personId }, select: { id: true, status: true, botFile: { select: { number: true } } } });
    if (!review) return { ok: false as const, reason: 'not_found' as const };
    if (review.status !== 'running') return { ok: false as const, reason: 'not_running' as const };
    // The member is found by the name exactly as it was listed; a name as it is SHOWN (cleaned) finds it too, when it is the only one that reads so.
    // This first look reads no `legacyKey` mark: a name that is already clean has the same hash either way, so it finds an old row too, and that is that member (it is inside this person's own review: no other person's row is ever read)
    let item = await tx.fileReviewItem.findFirst({ where: { reviewId, key: memberKeyOf(rawName) }, select: { id: true } });
    // A row made before the key was the listed name's hash holds the hash of the cleaned name: it is that member only when no other row reads the same once cleaned (two members that read alike are never told apart by a shown name)
    if (!item) {
      const legacy = await tx.fileReviewItem.findFirst({ where: { reviewId, legacyKey: true, key: memberKeyOf(name) }, select: { id: true, name: true } });
      if (legacy && (await tx.fileReviewItem.count({ where: { reviewId, name: legacy.name } })) === 1) item = { id: legacy.id };
    }
    if (!item) {
      const alike = await tx.fileReviewItem.findMany({ where: { reviewId, name }, select: { id: true }, take: 2 });
      if (alike.length === 1) item = alike[0];
    }
    if (!item) return { ok: false as const, reason: 'unknown_item' as const };
    await tx.fileReviewItem.update({
      where: { id: item.id },
      data: {
        state: input.state as string,
        reason,
        note: input.state === 'reviewed' ? note : null,
        findings: input.state === 'reviewed' ? counted : 0,
        problems: (input.state === 'reviewed' ? problems : []) as unknown as Prisma.InputJsonValue,
        reviewedAt: input.state === 'reviewed' ? now : null,
      },
    });
    await tx.fileReview.update({ where: { id: reviewId }, data: { updatedAt: now } });
    const row = await tx.fileReview.findUniqueOrThrow({ where: { id: reviewId }, include: INCLUDE });
    return { ok: true as const, review: viewOf(row, review.botFile.number) };
  });
}

/**
 * The review ends. `finished` only when every file it can read is reviewed; otherwise `stopped`, with the reason given (or `unfinished` when none) and the files not yet reviewed named in the view.
 * It never says finished with anything left. Ending a review that already ended answers it as it stands.
 */
export async function endReview(botId: string, personId: string, reviewId: string, reason?: unknown, now: Date = new Date()): Promise<Recorded> {
  if (reason !== undefined && reason !== null && !(STOP_REASONS as readonly string[]).includes(String(reason))) return { ok: false, reason: 'bad_input' };
  return prisma.$transaction(async (tx) => {
    // The review's row first: a members' list being added (carrying on) and an item being recorded take turns with this, so the members counted below are the ones it ends with
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM file_reviews WHERE id = ${reviewId} AND bot_id = ${botId} AND person_id = ${personId} FOR UPDATE`;
    if (locked.length === 0) return { ok: false as const, reason: 'not_found' as const };
    const review = await tx.fileReview.findFirst({ where: { id: reviewId, botId, personId }, include: { ...INCLUDE, botFile: { select: { number: true } } } });
    if (!review) return { ok: false as const, reason: 'not_found' as const };
    if (review.status === 'running') {
      const left = review.items.some((item) => item.state === 'pending');
      const row = await tx.fileReview.update({
        where: { id: reviewId },
        data: left ? { status: 'stopped', stopReason: (reason as string | null | undefined) ?? 'unfinished', updatedAt: now } : { status: 'finished', stopReason: null, updatedAt: now },
        include: INCLUDE,
      });
      return { ok: true as const, review: viewOf(row, review.botFile.number) };
    }
    return { ok: true as const, review: viewOf(review, review.botFile.number) };
  });
}

export type Found = { ok: true; review: ReviewView; file: 'same' | 'changed' } | { ok: false; reason: ReviewRefusal };

/**
 * The review as it stands, and whether its file is still the one that was reviewed. The person's file is checked again against Orbit's own record (own, direct chat, still there): a file that was
 * removed or is no longer theirs answers as such, and one that was replaced answers `changed` (a review of it is not carried on: `beginReview` starts a new one).
 */
export async function findReview(botId: string, personId: string, input: { reviewId?: string; ref?: unknown }, now: Date = new Date()): Promise<Found> {
  let row;
  if (input.reviewId) {
    row = await prisma.fileReview.findFirst({ where: { id: input.reviewId, botId, personId }, include: { ...INCLUDE, botFile: { select: { number: true } } } });
  } else {
    const number = numberOfRef(input.ref);
    if (number === null) return { ok: false, reason: 'bad_input' };
    const file = await prisma.botFile.findUnique({ where: { botId_number: { botId, number } }, select: { id: true } });
    if (!file) return { ok: false, reason: 'file_gone' };
    row = await prisma.fileReview.findFirst({ where: { botId, personId, botFileId: file.id }, orderBy: { createdAt: 'desc' }, include: { ...INCLUDE, botFile: { select: { number: true } } } });
  }
  if (!row) return { ok: false, reason: 'not_found' };
  const checked = await checkFileById(botId, personId, row.botFileId, now);
  if (!checked.ok) return { ok: false, reason: checked.reason };
  return { ok: true, review: viewOf(row, row.botFile.number), file: signatureOf(checked.file) === row.fileSig ? 'same' : 'changed' };
}
