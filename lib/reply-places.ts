import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import type { PendingNotes, ReplySlot } from '@/lib/reply-limits';

/**
 * A reply holds its place while it is being made. The limits count finished replies from usage rows (lib/reply-limits.ts); a reply that
 * is still being made has no row yet, so it is counted here: a typed reply as a place (`reply_places`), a voice note by its turn
 * (`voice_note_turns`) until its reply takes a place or is a row, a goal or task by its run (lib/brick-items.ts).
 *
 * A place is the reply's from the moment it is allowed until its usage row is written (one transaction), it is given back, or nobody has
 * renewed it for two minutes, which only happens when its server is gone. An ended place is kept for a day, so a late report still finds
 * what was asked and when.
 */
export const PLACE_STALE_MS = 2 * 60_000;
export const PLACE_KEPT_MS = 24 * 60 * 60_000;
export const REPLY_ID_MAX = 200;

/** A voice note reserved and not yet answered counts as on its way for this long (lib/voice-note-turns.ts). */
export const ON_THE_WAY_MS = 15 * 60_000;
/** A note answered a moment ago counts for this long too, as its reply's usage row may land after the answer. */
export const ANSWER_GAP_MS = 2 * 60_000;
/** How long a turn's words and answer are kept. */
export const BUFFER_MS = 15 * 60_000;

type Db = Prisma.TransactionClient | typeof prisma;

export const readReplyId = (value: unknown): string | null => (typeof value === 'string' && value && value.length <= REPLY_ID_MAX ? value : null);

/**
 * The lock a person's places are counted and taken under, then the lock of the pool every guest of a Brick shares. Always the last
 * locks a transaction takes (after the speech lock and the lock of a person's runs), so no two of them wait for each other.
 */
export async function lockReplies(tx: Pick<Prisma.TransactionClient, '$executeRaw'>, personKey: string, guestPoolBotId?: string | null): Promise<void> {
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`replies:${personKey}`}))`);
  if (guestPoolBotId) await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`replies:guests:${guestPoolBotId}`}))`);
}

export const livePlaces = (now: Date) => ({ endedAt: null, renewedAt: { gt: new Date(now.getTime() - PLACE_STALE_MS) } }) satisfies Prisma.ReplyPlaceWhereInput;

export const isLive = (place: { endedAt: Date | null; renewedAt: Date }, now: Date) => !place.endedAt && place.renewedAt.getTime() > now.getTime() - PLACE_STALE_MS;

/** The typed replies being made that count against one limit, in the window that began at `since`. `except` is the reply asking. */
export function placesOnTheWay(db: Db, pending: PendingNotes, since: Date, now: Date, except?: { botId: string; replyId: string }): Promise<number> {
  return db.replyPlace.count({
    where: {
      ...livePlaces(now),
      askedAt: { gte: since },
      ...(pending.guestsOnly ? { guest: true } : { personKey: pending.personKey }),
      ...(pending.botId ? { botId: pending.botId } : {}),
      ...(pending.notOwnKey ? { source: { not: 'own-key' } } : {}),
      ...(except ? { NOT: { botId: except.botId, replyId: except.replyId } } : {}),
    },
  });
}

type NoteRow = { botId: string | null; clientTurnId: string };

/**
 * The notes whose reply is counted elsewhere: it has a place of its own (being made, or given back), or it is a usage row already.
 */
async function handedOn(db: Db, notes: NoteRow[]): Promise<Set<string>> {
  const named = notes.filter((note): note is { botId: string; clientTurnId: string } => !!note.botId);
  if (named.length === 0) return new Set();
  const places = await db.replyPlace.findMany({ where: { OR: named.map((note) => ({ botId: note.botId, replyId: note.clientTurnId })) }, select: { botId: true, replyId: true } });
  const rows = await db.botsAiUsage.findMany({
    // A failed report counts nothing, so its note still holds its place while it can be answered
    where: { OR: named.map((note) => ({ botId: note.botId, replyId: note.clientTurnId })), error: false, greeting: false, imageRead: false },
    select: { botId: true, replyId: true },
  });
  return new Set([...places, ...rows].map((one) => JSON.stringify([one.botId, one.replyId])));
}

/**
 * The replies still to come from notes already reserved, for one limit, counted under the reservations' lock (their usage rows do not exist yet):
 * - a note not yet heard counts for the time it is expected to take;
 * - a note heard counts for as long as its words are kept (the answer stage can still run from them), not for a time from when it was reserved;
 * - a note whose answer is being made counts while its lease is live, however long ago it was reserved (a heard note takes its answer lease up to as
 *   long as its words are kept after it was heard), and not when its reply was already reported: that reply is a usage row
 *   (counted by the caller), made after the answer stage began. Each such row is matched to one note, the earliest started first, so two notes being
 *   answered with one reply reported leave one on the way.
 * A note whose reply names it (a place or a usage row with its turn id) is counted there instead, and not here. `since` leaves out notes
 * asked before the window, and `except` is the note that is itself asking.
 */
export async function notesOnTheWay(tx: Db, slot: Pick<ReplySlot, 'pending' | 'usage'>, now: Date, since?: Date, except?: { botId: string; replyId: string }): Promise<number> {
  const mine: Prisma.VoiceNoteTurnWhereInput = {
    scope: 'bot',
    released: false,
    personKey: slot.pending.guestsOnly ? { startsWith: 'guest:' } : slot.pending.personKey,
    ...(slot.pending.botId ? { botId: slot.pending.botId } : {}),
    ...(slot.pending.notOwnKey ? { replySource: { in: ['universe-ai', 'provider'] } } : {}),
    ...(since ? { createdAt: { gte: since } } : {}),
    ...(except ? { NOT: { botId: except.botId, clientTurnId: except.replyId } } : {}),
  };
  const recently = { gt: new Date(now.getTime() - ON_THE_WAY_MS) };
  const waiting = await tx.voiceNoteTurn.findMany({
    where: {
      AND: [
        mine,
        {
          OR: [
            { state: { in: ['reserved', 'hearing'] }, createdAt: recently },
            { state: 'heard', bufferUntil: { gt: now } },
            // A heard note with no time kept for its words (made before they were kept): counted for as long as a note on its way is
            { state: 'heard', bufferUntil: null, createdAt: recently },
            // A note answered a moment ago: its reply's usage row is reported separately and may land after the answer, so for a short while
            // it is counted here as well (twice at worst, with the row, never missed). Only that short while: its answer is kept for much longer
            { state: { in: ['answered', 'delivered'] }, bufferUntil: { gt: new Date(now.getTime() + BUFFER_MS - ANSWER_GAP_MS) } },
          ],
        },
      ],
    },
    select: { botId: true, clientTurnId: true },
  });
  const answering = await tx.voiceNoteTurn.findMany({
    where: { ...mine, state: 'answering', leaseUntil: { gt: now } },
    select: { botId: true, clientTurnId: true, updatedAt: true },
    orderBy: { updatedAt: 'asc' },
  });
  const elsewhere = await handedOn(tx, [...waiting, ...answering]);
  const here = (note: NoteRow) => !elsewhere.has(JSON.stringify([note.botId, note.clientTurnId]));
  const stillWaiting = waiting.filter(here).length;
  const stillAnswering = answering.filter(here);
  if (stillAnswering.length === 0) return stillWaiting;
  // Rows that name their reply were matched by name above. The others (an older bot server) are matched by time
  const reported = await tx.botsAiUsage.findMany({
    where: { AND: [slot.usage, { replyId: null, timestamp: { gte: stillAnswering[0].updatedAt } }] },
    select: { timestamp: true },
    orderBy: { timestamp: 'asc' },
  });
  let next = 0;
  let unreported = 0;
  for (const turn of stillAnswering) {
    while (next < reported.length && reported[next].timestamp < turn.updatedAt) next += 1;
    if (next < reported.length) next += 1;
    else unreported += 1;
  }
  return stillWaiting + unreported;
}

/** One reply of one Brick, as the bot server names it. */
export type ReplyName = { botId: string; replyId: string };

/** The replies the bot server names, or null when the list is not one. */
export function readReplyNames(value: unknown): ReplyName[] | null {
  if (!Array.isArray(value) || value.length > 1_000) return null;
  const names: ReplyName[] = [];
  for (const one of value) {
    const botId = (one as { botId?: unknown } | null)?.botId;
    const replyId = readReplyId((one as { replyId?: unknown } | null)?.replyId);
    if (typeof botId !== 'string' || !botId || botId.length > 255 || !replyId) return null;
    names.push({ botId, replyId });
  }
  return names;
}

/**
 * The bot server is still making these replies. A place that went quiet (its server could not reach Orbit for a while) holds again; one
 * that was given back stays given back.
 */
export async function renewPlaces(names: ReplyName[], now: Date = new Date()): Promise<void> {
  if (names.length === 0) return;
  await prisma.replyPlace.updateMany({ where: { endedAt: null, OR: names }, data: { renewedAt: now } });
}

/**
 * These replies ended without a usage row, so their places are given back. A voice note that never reached the limit question has no
 * place yet: it is given one that has ended, so the note no longer counts as a reply on its way.
 */
export async function givePlacesBack(names: ReplyName[], now: Date = new Date()): Promise<void> {
  for (const { botId, replyId } of names) {
    const ended = await prisma.replyPlace.updateMany({ where: { botId, replyId, endedAt: null }, data: { endedAt: now } });
    if (ended.count > 0) continue;
    const note = await prisma.voiceNoteTurn.findFirst({ where: { scope: 'bot', botId, clientTurnId: replyId }, select: { personKey: true, replySource: true, createdAt: true } });
    if (!note) continue;
    await prisma.replyPlace.createMany({
      data: [{ botId, replyId, personKey: note.personKey, guest: note.personKey.startsWith('guest:'), source: note.replySource ?? 'universe-ai', askedAt: note.createdAt, renewedAt: now, endedAt: now }],
      skipDuplicates: true,
    });
  }
}

/** Places nobody will look for again. */
export async function sweepPlaces(now: Date = new Date()): Promise<void> {
  await prisma.replyPlace.deleteMany({ where: { renewedAt: { lt: new Date(now.getTime() - PLACE_KEPT_MS) } } });
}

/** The id the bot server made for a report it sends until it is saved. Anything else is no id. */
export const readReportId = (value: unknown): string | null => (typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ? value.toLowerCase() : null);

/** The key such a report's row is written under, so it is one row however often it is sent. */
export const sentReportKey = (botId: string, reportId: string): string => `u-${createHash('sha256').update(JSON.stringify([botId, reportId])).digest('base64url')}`.slice(0, 36);
