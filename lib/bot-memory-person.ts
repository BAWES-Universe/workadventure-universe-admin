import { clearOwnerCheckReferences } from '@/lib/brick-check-clear';
import { dropNightNotes } from '@/lib/overnight-notes';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { botStands, purgedUnderLock } from '@/lib/brick-purge-lock';
import { apartIdOf, currentIdOf, earlierIdOf, isSetAsideId, isEmailId, isMadeFromEmail, nameForBotServer, storedPlayerId, type BotServerAsker } from '@/lib/player-id';
import { memoryItemsOf, withoutForgotten, withoutItems, MEMORY_ITEM_KINDS, type ForgottenKey, type MemoryItem, type MemoryItemKind } from '@/lib/bot-memory-items';

/**
 * A person's own view of what a bot remembers about them, and their Forget (game #2003). It is for the person alone:
 * the bot's owner, its managers and a super admin never read the list through here, and nothing here takes a "who" from
 * the request body. A bot's memory is kept per bot and person (`bots_memory`), so another person's rows are never found.
 */

export interface Remembering {
  /** Their Orbit account. */
  userId: string;
  /** The ids they may be saved under: their account's, and the guest id a sign-in that could not be checked is saved under. */
  refs: string[];
  /** Their address, which the release before #505 may still write a Forget under. */
  address?: string;
}

export async function rememberingOf(userId: string): Promise<Remembering | null> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, uuid: true, email: true, isGuest: true } });
  if (!user || user.isGuest) return null;
  return { userId: user.id, refs: [...new Set([user.uuid, storedPlayerId(user.uuid), ...(user.email ? [storedPlayerId(user.email)] : [])])], ...(user.email ? { address: user.email } : {}) };
}

/** Every id a Brick may keep an account under: the ones a person's own Forget goes by, and those of its rows. */
export async function idsOfAccount(db: Pick<MemoryTx, 'user' | 'botsMemory'>, botId: string, userId: string | null): Promise<string[]> {
  if (!userId) return [];
  const account = await db.user.findUnique({ where: { id: userId }, select: { email: true, uuid: true } });
  const kept = await db.botsMemory.findMany({ where: { botId, userId }, select: { userUuid: true } });
  return [...new Set([...(account ? [account.uuid, storedPlayerId(account.uuid)] : []), ...(account?.email ? [storedPlayerId(account.email)] : []), ...(kept ?? []).map((row) => row.userUuid)])];
}

// One of their ids never gives them a row that names another account
function rowsWhere(botId: string, who: Remembering): Prisma.BotsMemoryWhereInput {
  return { botId, OR: [{ userId: who.userId }, { userUuid: { in: who.refs }, userId: null }] };
}

/**
 * Their ids, less any under which the Brick keeps another account's memory: nothing is forgotten in that one's name. A bot
 * server that matches saved ids reads an address as the saved id made from it, so an id is left out where either is held.
 */
async function refsNotHeldByOthers(db: Pick<MemoryTx, 'botsMemory'>, botId: string, who: Remembering): Promise<string[]> {
  const held = await db.botsMemory.findMany({ where: { botId, userUuid: { in: who.refs.flatMap((ref) => [ref, storedPlayerId(ref)]) }, AND: [{ userId: { not: null } }, { userId: { not: who.userId } }] }, select: { userUuid: true } });
  const taken = new Set(held.map((row) => row.userUuid));
  return who.refs.filter((ref) => !taken.has(ref) && !taken.has(storedPlayerId(ref)));
}

/** What was forgotten for the people these rows of this bot are kept under, by that id. */
async function forgottenFor(botId: string, mine: { userUuid: string; userId: string | null }[]): Promise<Map<string, ForgottenKey[]>> {
  const userUuids = mine.map((row) => row.userUuid);
  // The saved id a row answers to: a row kept as history, or one still under an email, has its own
  const savedOf = (userUuid: string) => storedPlayerId(currentIdOf(userUuid));
  const asked = [...new Set(userUuids.flatMap((userUuid) => [userUuid, savedOf(userUuid)]))];
  const rows = asked.length === 0 ? [] : await prisma.botMemoryItemForget.findMany({ where: { botId, userUuid: { in: asked } }, select: { userUuid: true, itemKey: true, createdAt: true } });
  const byId = new Map<string, ForgottenKey[]>();
  for (const row of rows) byId.set(row.userUuid, [...(byId.get(row.userUuid) ?? []), { itemKey: row.itemKey, createdAt: row.createdAt }]);
  // What was forgotten under the person's saved id holds for such a row too, unless that id is another account's now
  const byPerson = new Map<string, ForgottenKey[]>();
  for (const { userUuid, userId } of mine) {
    const saved = savedOf(userUuid);
    let theirs = saved === userUuid ? [] : (byId.get(saved) ?? []);
    if (theirs.length > 0 && userId) {
      const holder = await accountOfSaved(prisma, botId, saved);
      if (holder && holder !== userId) theirs = [];
    }
    const keys = [...(byId.get(userUuid) ?? []), ...theirs];
    if (keys.length > 0) byPerson.set(userUuid, keys);
  }
  return byPerson;
}

export interface MyMemory {
  items: MemoryItem[];
}

/** What the bot remembers about this person, from every row it keeps for them, without what they forgot. */
export async function listMyMemory(botId: string, who: Remembering): Promise<MyMemory> {
  // What the release before #505 wrote under their email since the move is theirs to see too; a read still answers without it
  await adoptEmailRows(botId).catch((error: unknown) => console.error('Error moving earlier memory to the saved id:', error instanceof Error ? error.message : 'unknown'));
  const rows = await prisma.botsMemory.findMany({ where: rowsWhere(botId, who), select: { userUuid: true, userId: true, memories: true } });
  const forgotten = await forgottenFor(botId, rows);
  const seen = new Set<string>();
  const items: MemoryItem[] = [];
  for (const row of rows) {
    for (const item of memoryItemsOf(withoutForgotten(row.memories, forgotten.get(row.userUuid) ?? []))) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
  }
  return { items };
}

/**
 * Held until the write: a Forget that reaches a row under another name's lock waits for it, so each reads what the other
 * left and neither puts back what the other took out.
 */
async function lockRows(tx: MemoryTx, ids: number[]): Promise<void> {
  if (ids.length > 0) await tx.$executeRaw`SELECT "id" FROM "bots_memory" WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR UPDATE`;
}

/** Everything that writes or forgets one person's memory of one bot takes this first, so they take turns. */
export type MemoryTx = Prisma.TransactionClient;

export async function lockPeople(tx: MemoryTx, botId: string, userUuids: string[]): Promise<void> {
  // In one order, so two of them never wait on each other
  for (const userUuid of [...new Set(userUuids)].sort()) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`bots_memory:${botId}:${userUuid}`}))`;
  }
}

/** A save may only be written while every note that could stop it for having arrived before a report is surely still kept. */
export const FORGET_DONE_KEPT_MS = 60 * 60 * 1000;

/**
 * How long a reported Forget is noted (lib/forget-notes-sweep.ts): longer than a bot server can still hold what it was
 * made from. What a stopping server leaves for the next one waits up to 7 days.
 */
export const FORGET_NOTE_KEPT_MS = 8 * 24 * 60 * 60 * 1000;

/** A whole Forget of this person was reported since this save arrived: the bot server has dropped what it was made from. */
async function reportedSince(tx: MemoryTx, botId: string, userUuid: string, since: number): Promise<boolean> {
  return !!(await tx.botMemoryForgetDone.findFirst({ where: { botId, doneAt: { gte: await onDatabaseClock(tx, since) }, OR: [{ userUuid }, { userUuid: null }] }, select: { id: true } }));
}

/**
 * A moment this process saw (performance.now()), as the database's clock has it: a note's time is written by the database.
 * Only the time gone by is taken from this server, from a clock that is never set back or forward, and the answer errs
 * early, which holds a save and keeps a note.
 */
export async function onDatabaseClock(tx: MemoryTx, moment: number): Promise<Date> {
  const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS "now"`;
  // The stored times are whole milliseconds, so one more is allowed for rounding
  return new Date(now.getTime() - (performance.now() - moment) - 1);
}

/**
 * Taken by every Forget before any person's or row's lock (after lockRowMoves), and by the database when it numbers one
 * (bot_memory_forgets' trigger): a Brick's numbers then show in order, and two Forgets never wait on each other.
 */
export const lockForgetNumbers = (tx: Pick<MemoryTx, '$executeRaw'>, botId: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`bot_forgets:${botId}`}))`;

/** The order one press puts its Forgets down in: an address last, so that a report of it takes the saved id's notice too (acknowledgeForgets). */
export const addressesLast = (names: Iterable<string>): string[] => [...names].sort((a, b) => Number(isEmailId(a)) - Number(isEmailId(b)));

/** How far a bot server has heard the Forgets of a Brick: the highest number it has, or, before it has one, since when (performance.now()) it has held anything of the Brick's. */
export type ForgetsHeard = { number: number } | { since: number };

/** What a bot server that numbers Forgets sends with a save or a read; undefined from one that does not. Durations only: no clock of its is compared. */
export function forgetsHeardOf(number: unknown, heldMs: unknown, arrived: number): ForgetsHeard | undefined {
  const read = (value: unknown): number => (typeof value === 'number' ? value : typeof value === 'string' && value !== '' ? Number(value) : NaN);
  const heard = read(number);
  if (Number.isInteger(heard) && heard >= 0 && heard < 2 ** 31) return { number: heard };
  const held = read(heldMs);
  return Number.isFinite(held) && held >= 0 ? { since: arrived - held } : undefined;
}

/** A reported whole Forget of this person that the bot server had not heard of when it sent what it sends. */
async function unheard(tx: MemoryTx, botId: string, userUuid: string, from: ForgetsHeard): Promise<boolean> {
  const later = 'number' in from ? { number: { gt: from.number } } : { doneAt: { gte: await onDatabaseClock(tx, from.since) } };
  return !!(await tx.botMemoryForgetDone.findFirst({ where: { botId, ...later, OR: [{ userUuid }, { userUuid: null }] }, select: { id: true } }));
}

/** A save that has waited half as long as reports are noted: the note that would stop it may be gone, so nothing is written from it. */
const waitedTooLong = (since: number): boolean => performance.now() - since >= FORGET_DONE_KEPT_MS / 2;

/**
 * Where a copy of what is remembered of a person stands among the others: the number the bot server gave the save (`revision`, never
 * the same twice and only rising), or, from a bot server that gives none, when it last changed what it holds.
 */
const orderOf = (memories: unknown): number | undefined => {
  const { revision, lastUpdated } = (memories ?? {}) as { revision?: unknown; lastUpdated?: unknown };
  for (const at of [revision, lastUpdated]) if (typeof at === 'number' && Number.isFinite(at)) return at;
  return undefined;
};

/** A time this far past Orbit's own clock is a bot server's clock gone wrong: it must not hold every save after it. */
const CLOCK_AHEAD_MS = 10 * 60 * 1000;

const numbered = (memories: unknown): boolean => typeof (memories as { revision?: unknown } | null | undefined)?.revision === 'number';

/**
 * Where the copy sent and the copy stored stand. Two numbered ones go by their numbers, and so do two that are not by when each
 * changed. Of a numbered one and one that is not, both go by when they changed: a number is when a copy was sent, which may be
 * long after what it holds last changed, so it cannot be set against a time of change.
 */
const places = (sent: unknown, stored: unknown): [number | undefined, number | undefined] => {
  if (numbered(sent) !== numbered(stored)) {
    const [a, b] = [sent, stored].map((copy) => (copy as { lastUpdated?: unknown } | null | undefined)?.lastUpdated);
    if (typeof a === 'number' && Number.isFinite(a) && typeof b === 'number' && Number.isFinite(b)) return [a, b];
  }
  return [orderOf(sent), orderOf(stored)];
};

/** One way to write a value, whatever order its keys came in (the database keeps its own). */
const written = (value: unknown): string =>
  JSON.stringify(value, (_key, one) => (one && typeof one === 'object' && !Array.isArray(one) ? Object.fromEntries(Object.keys(one).sort().map((key) => [key, (one as Record<string, unknown>)[key]])) : one));

/** What a copy holds, apart from the number its save was given. */
const held = (memories: unknown): string => written({ ...(memories as Record<string, unknown>), revision: undefined });

/**
 * What stands against writing this copy over the stored one: `stored`, where the stored one stands (its number, or when it changed), or 'same' when it is what
 * is stored already (a save sent twice). An older copy that arrives late is not written over a newer one, one that cannot be
 * placed does not replace one that can, and of two different copies with one number the first to be written stays.
 */
async function against(tx: MemoryTx, botId: string, userUuid: string, memories: unknown, emotions: unknown): Promise<{ stored: number } | 'same' | undefined> {
  if (!memories) return undefined;
  const row = await tx.botsMemory.findUnique({ where: { botId_userUuid: { botId, userUuid } }, select: { memories: true, emotions: true } });
  const [sent, stored] = places(memories, row?.memories);
  if (stored === undefined || stored > Date.now() + CLOCK_AHEAD_MS) return undefined;
  if (sent === undefined || sent < stored) return { stored };
  if (sent > stored) return undefined;
  if (held(memories) !== held(row?.memories)) return { stored };
  if (!emotions || written(emotions) === written(row?.emotions)) return 'same';
  // A bot server that numbers nothing changes how somebody feels without moving the time
  return numbered(memories) || numbered(row?.memories) ? { stored } : undefined;
}

/**
 * One rule for what is written to a person's memory row: the save and every Forget run under the same lock, and a save
 * takes out what was forgotten as it is when it writes, not as it was when the save began. Whatever a Forget wrote before
 * the lock was given is read here; whatever comes after waits until the save is written, and then takes it out.
 * `since` is when the save arrived (performance.now()): a whole Forget the bot server has reported since then holds too, as the save was made
 * from what it held before it dropped the person. Nor is one written that has waited so long that the note of such a report
 * may be gone, or one from a bot server that had not heard of a Forget of theirs (`heard`: what it sent), or one that does not come after what is stored (`onNewer` is then given the stored one's number). 'same':
 * it is stored already, so there is nothing to write.
 */
export async function saveMemoryRow<T>(
  botId: string,
  userUuid: string,
  memories: unknown,
  write: (tx: MemoryTx, memories: unknown) => Promise<T>,
  since?: number,
  onNewer?: (stored: number) => void,
  emotions?: unknown,
  heard?: ForgetsHeard,
  sent?: string | null,
  about?: { userName?: string | null; isGuest: boolean; lastEmotionUpdate?: Date },
): Promise<T | null | false | 'same'> {
  return prisma.$transaction(async (tx) => {
    // Under the lock a purge takes, after looking for its marker again: nothing is written for a Brick that was purged while this save ran, and a
    // purge that begins now waits for this write and deletes it. null: purged, nothing was written.
    if (await purgedUnderLock(tx, botId)) return null;
    await lockPeople(tx, botId, [userUuid]);
    // Nor for a bot that was deleted. After the person's lock, as everyone takes the two: a Forget holds that lock while it waits
    // for a delete, and the delete waits for whoever holds the bot's row
    if (!(await botStands(tx, botId))) return null;
    const forgotten = async () => {
      // A whole Forget already waiting, of this person or of everyone, asked for since this save was checked
      const waiting = await tx.botMemoryForget.findFirst({ where: { botId, reportedAt: null, OR: [{ userUuid }, { userUuid: null }] }, select: { id: true } });
      if (waiting) return true;
      // After the look above: a report takes the Forget away and notes it in one go, so one of the two looks sees it
      if (heard && (await unheard(tx, botId, userUuid, heard))) return true;
      return since !== undefined && (await reportedSince(tx, botId, userUuid, since));
    };
    if (await forgotten()) return false;
    // Its age is looked at after the notes were read, so none of this save's could have been dropped before that read
    if (since !== undefined && waitedTooLong(since)) return false;
    const rows = memories ? await tx.botMemoryItemForget.findMany({ where: { botId, userUuid }, select: { userUuid: true, itemKey: true, createdAt: true } }) : [];
    const keys: ForgottenKey[] = rows.map(({ itemKey, createdAt }) => ({ itemKey, createdAt }));
    const clean = keys.length > 0 ? withoutForgotten(memories, keys) : memories;
    // Compared and written under the one lock, so of two saves at once the newer one is what stays
    const stands = await against(tx, botId, userUuid, clean, emotions);
    if (stands === 'same') {
      // Nothing remembered to write, but whose the row is follows the address as it does on a write, and so does what the save says
      // about them: their name, whether they are a guest (never of a row that names an account: a save that does not say reads as
      // a guest's), and a later time for how they feel. The row keeps its time of change
      const account = await accountForSave(tx, botId, userUuid, sent ?? null);
      const where = { botId_userUuid: { botId, userUuid } };
      const row = await tx.botsMemory.findUnique({ where, select: { userId: true, userName: true, isGuest: true, lastEmotionUpdate: true, updatedAt: true } });
      if (row) {
        const felt = about?.lastEmotionUpdate;
        const named = account === undefined ? row.userId : account;
        const change = {
          ...(account !== undefined && row.userId !== account ? { userId: account } : {}),
          ...(about?.userName && row.userName !== about.userName ? { userName: about.userName } : {}),
          ...(about && row.isGuest !== about.isGuest && !(about.isGuest && named) ? { isGuest: about.isGuest } : {}),
          ...(felt && (!row.lastEmotionUpdate || felt > row.lastEmotionUpdate) ? { lastEmotionUpdate: felt } : {}),
        };
        if (Object.keys(change).length > 0) await tx.botsMemory.update({ where, data: { ...change, updatedAt: row.updatedAt } });
      }
      return stands;
    }
    if (stands) {
      onNewer?.(stands.stored);
      return false;
    }
    const saved = await write(tx, clean);
    // Looked at again: a clean-up of old rows takes no person's lock, so it can delete the row and put a Forget down between the
    // look above and this write, which then puts the row back. Its Forget may already be reported too. Undone as a whole
    if (await forgotten()) throw new ForgottenMeanwhile();
    return saved;
  }, { timeout: 70_000, maxWait: 10_000 }).catch((error: unknown) => {
    if (error instanceof ForgottenMeanwhile) return false as const;
    throw error;
  });
}

/** Ends a save's transaction, so that nothing of it stays. */
class ForgottenMeanwhile extends Error {}

/**
 * Put a Forget down for good for these people, and drop its thing from their rows, in one go. Under the same lock as a
 * save, the rows are read again inside the transaction, so a save that arrived after the first read is never written
 * over, and one that comes after is stripped by the Forget written here. A person with no row still gets the Forget.
 * `at` is when the person asked, when the bot server tells us late (a report it had to retry): a thing they said again
 * after that is theirs to keep, so a late report must not make the Forget newer than it was. A Forget already kept as
 * newer stays as it is.
 */
export async function forgetKeys(botId: string, userUuids: string[], keys: Map<string, MemoryItemKind>, at?: Date, owner?: string): Promise<void> {
  const ids = new Set(keys.keys());
  const people = [...new Set(userUuids)];
  await prisma.$transaction(async (tx) => {
    await lockPeople(tx, botId, people);
    // A late report about a deleted bot writes nothing: its Forgets went with it
    if (!(await botStands(tx, botId))) return;
    // Taken once the lock is held: a Forget that waited for another one is not older than it
    const now = at ?? new Date();
    // Rows kept as history lose the thing too: those of the account this Forget is for
    const history: Prisma.BotsMemoryWhereInput[] = [];
    for (const userUuid of people) history.push(...(await historyRows(tx, botId, userUuid, owner)));
    const theirs: Prisma.BotsMemoryWhereInput = history.length === 0 ? { userUuid: { in: people } } : { OR: [{ userUuid: { in: people } }, ...history] };
    // A person's own Forget never rewrites a row that names another account
    const mine: Prisma.BotsMemoryWhereInput = owner ? { AND: [{ OR: [{ userId: null }, { userId: owner }] }] } : {};
    const found: { id: number }[] = await tx.botsMemory.findMany({ where: { botId, ...theirs, ...mine }, select: { id: true } });
    const rowIds = found.map((row) => row.id);
    await lockRows(tx, rowIds);
    const fresh = await tx.botsMemory.findMany({ where: { id: { in: rowIds } }, select: { id: true, userUuid: true, memories: true } });
    // With a time (a late report), a thing said after the Forget stays in the rows too; without one, every match goes
    const asked = new Map<string, Map<string, Date>>();
    for (const userUuid of people) {
      asked.set(userUuid, new Map());
      // No bot server holds a row set aside: its marker is for what Orbit keeps and shows, and counts as dropped
      const droppedAt = isSetAsideId(userUuid) ? now : null;
      for (const [itemKey, kind] of keys) {
        // A Forget kept as newer, by a late report or by another Forget that took its turn first, is never made older
        const kept = await tx.botMemoryItemForget.findUnique({ where: { botId_userUuid_itemKey: { botId, userUuid, itemKey } }, select: { createdAt: true } });
        const newer = kept !== null && kept.createdAt > now;
        if (at) asked.get(userUuid)!.set(itemKey, newer ? kept.createdAt : now);
        await tx.botMemoryItemForget.upsert({
          where: { botId_userUuid_itemKey: { botId, userUuid, itemKey } },
          // Forgotten again after it was said again: the Forget is as new as the second one (never older than one already kept)
          update: newer ? { droppedAt } : { createdAt: now, droppedAt },
          create: { botId, userUuid, itemKey, kind, createdAt: now, ...(droppedAt && { droppedAt }) },
        });
      }
    }
    for (const row of fresh) {
      await tx.botsMemory.update({ where: { id: row.id }, data: { memories: (withoutItems(row.memories, ids, at ? asked.get(currentIdOf(row.userUuid)) : undefined).data ?? Prisma.DbNull) as Prisma.InputJsonValue } });
    }
    // and the notes their Brick's nights wrote from those chats (universe-ux #135)
    await dropNightNotes(tx, botId, people);
  }, { timeout: 70_000, maxWait: 10_000 });
}

/**
 * Forget one thing, by the id the list gave. False when the bot does not remember it (any more): nothing was written.
 * Every row of theirs that holds it loses it, and the bot server is told to drop it from what it keeps in memory.
 */
export async function forgetMyItem(botId: string, who: Remembering, itemId: string): Promise<boolean> {
  await adoptEmailRows(botId);
  const rows = await prisma.botsMemory.findMany({ where: rowsWhere(botId, who), select: { id: true, userUuid: true, userId: true, memories: true } });
  const forgotten = await forgottenFor(botId, rows);
  const holding = rows.filter((row) => memoryItemsOf(withoutForgotten(row.memories, forgotten.get(row.userUuid) ?? [])).some((item) => item.id === itemId));
  if (holding.length === 0) return false;
  const kind = memoryItemsOf(holding[0].memories).find((item) => item.id === itemId)?.kind ?? 'fact';
  // For every name the bot server may know them by, not only the rows that hold it: it may hold the thing under a name Orbit has no row for
  // yet, and a save under that name must not bring it back
  await forgetKeys(botId, [...(await refsNotHeldByOthers(prisma, botId, who)), ...rows.map((row) => row.userUuid)], new Map([[itemId, kind]]), undefined, who.userId);
  return true;
}

/**
 * Forget everything the bot remembers about this person: its notes, how it feels about them, the lines it keeps of
 * the chat and the notes of its file reviews. The chat itself and their files stay (they are not what a bot remembers). Each thing is also kept as
 * forgotten, so a restored row is as empty as this one, and the bot server drops the person from memory whole, as it
 * does for a Forget a manager pressed (see lib/bot-privacy.ts). Returns how many things were in the list.
 */
export async function forgetMyEverything(botId: string, who: Remembering): Promise<number> {
  await adoptEmailRows(botId);
  const found = await prisma.botsMemory.findMany({ where: rowsWhere(botId, who), select: { id: true, userUuid: true } });
  return prisma.$transaction(async (tx) => {
    await lockRowMoves(tx, botId);
    await lockForgetNumbers(tx, botId);
    // Locked (with every save of theirs) and read again here, so what a save wrote a moment ago is forgotten too
    await lockPeople(tx, botId, [...who.refs, ...found.map((row) => row.userUuid)]);
    // Then the Brick, which a delete holds: the two take turns, and no Forget is left for a Brick that is gone. After the locks
    // above, so nothing that waits for them holds the Brick's row meanwhile
    if (!(await botStands(tx, botId))) return 0;
    // Taken once the lock is held, and never older than a Forget another one wrote first
    const now = new Date();
    if (found.length > 0) await tx.$queryRaw`SELECT id FROM bots_memory WHERE id IN (${Prisma.join(found.map((row) => row.id))}) FOR UPDATE`;
    const rows = await tx.botsMemory.findMany({ where: rowsWhere(botId, who), select: { id: true, userUuid: true, memories: true } });
    let count = 0;
    for (const row of rows) {
      const items = memoryItemsOf(row.memories);
      count = Math.max(count, items.length);
      const droppedAt = isSetAsideId(row.userUuid) ? now : null;
      for (const item of items) {
        const kept = await tx.botMemoryItemForget.findUnique({ where: { botId_userUuid_itemKey: { botId, userUuid: row.userUuid, itemKey: item.id } }, select: { createdAt: true } });
        await tx.botMemoryItemForget.upsert({
          where: { botId_userUuid_itemKey: { botId, userUuid: row.userUuid, itemKey: item.id } },
          update: kept && kept.createdAt > now ? { droppedAt } : { createdAt: now, droppedAt },
          create: { botId, userUuid: row.userUuid, itemKey: item.id, kind: item.kind, createdAt: now, ...(droppedAt && { droppedAt }) },
        });
      }
      await tx.botsMemory.deleteMany({ where: { id: row.id } });
    }
    // The person as a whole, by every id the bot server may name them by, saved or not: it drops them from memory, and
    // Orbit skips their saves until it says it did. A row's own id is one of them too.
    for (const userUuid of addressesLast(new Set([...(await refsNotHeldByOthers(tx, botId, who)), ...rows.map((row) => row.userUuid)]))) {
      // None for a row no bot server holds
      if (!isSetAsideId(userUuid)) await tx.botMemoryForget.create({ data: { botId, userUuid } });
    }
    // What the Brick kept of a long file review (notes it wrote about their files) is something it remembers about them too: it goes with the rest. The files themselves stay
    await tx.fileReview.deleteMany({ where: { botId, personId: who.userId } });
    await clearOwnerCheckReferences(tx, botId, who.userId);
    await dropNightNotes(tx, botId, [who.userId, ...who.refs]);
    // And how they like things done, when it is their own Brick
    await tx.brickCorrection.deleteMany({ where: { botId, ownerId: who.userId } });
    return count;
  }, { timeout: 70_000, maxWait: 10_000 });
}

/**
 * The bot server's own Forget of one thing it holds for a person, by its key (a "forget that" said in the chat). It may
 * hold a thing Orbit has not saved yet, so this needs no row: the key is kept as forgotten, and a row that has it loses it.
 */
export async function forgetItemKey(botId: string, userUuid: string, itemKey: string, kind: MemoryItemKind, at?: Date): Promise<void> {
  await forgetKeys(botId, [userUuid], new Map([[itemKey, kind]]), at);
}

export const isMemoryItemKind = (value: unknown): value is MemoryItemKind => typeof value === 'string' && (MEMORY_ITEM_KINDS as readonly string[]).includes(value);

/** What the bot server is told to drop from what it keeps in memory: the things forgotten that it has not reported yet. */
export interface ItemForgetNotice {
  id: string;
  userUuid: string;
  itemKey: string;
  kind: string;
  /** When it was forgotten, in milliseconds: a thing the person said again after this is theirs to keep. */
  at: number;
}

/** The most notices one report to the bot server carries; the bot server can acknowledge that many in one go. */
export const ITEM_FORGET_BATCH = 1000;

export async function takeItemForgets(botId: string, asker: BotServerAsker): Promise<ItemForgetNotice[]> {
  // The limit counts what this bot server can be told: the ones it cannot be named never fill the batch and hold up the rest
  const nameable: Prisma.BotMemoryItemForgetWhereInput = asker.savedIds
    ? {}
    : { OR: [{ NOT: { userUuid: { startsWith: 'unverified-' } } }, { userUuid: { in: [...(asker.emails?.keys() ?? [])] } }] };
  const rows = await prisma.botMemoryItemForget.findMany({ where: { botId, droppedAt: null, ...nameable }, select: { id: true, userUuid: true, itemKey: true, kind: true, createdAt: true }, orderBy: { createdAt: 'asc' }, take: ITEM_FORGET_BATCH });
  // As for a whole Forget: a notice this bot server cannot act on is not handed out, so it is not reported as dropped
  return rows.flatMap(({ createdAt, ...row }) => {
    const userUuid = nameForBotServer(row.userUuid, asker);
    return userUuid === undefined ? [] : [{ ...row, userUuid, at: createdAt.getTime() }];
  });
}

/** The accounts whose address stands for one of these saved ids: saved id to address. */
async function accountAddressesFor(savedIds: string[], db: Pick<MemoryTx, '$queryRaw'> = prisma): Promise<Map<string, string>> {
  if (savedIds.length === 0) return new Map();
  const found = await db.$queryRaw<{ address: string }[]>`
    SELECT a."address" FROM (SELECT "email" AS "address" FROM "users" UNION SELECT "uuid" FROM "users") a
    WHERE a."address" ~ '^[^@[:space:]]+@[^@[:space:]]+$'
      AND 'unverified-' || left(encode(sha256(convert_to(a."address", 'UTF8')), 'hex'), 32) IN (${Prisma.join(savedIds)})`;
  return new Map(found.map(({ address }) => [storedPlayerId(address), address]));
}

/**
 * The waiting Forgets of this Brick that name somebody by an id made from an address it was not sent: saved id to address. From
 * the Brick's own Forgets kept under an address, or else the account that holds it.
 */
async function addressesForUnnamed(botId: string, sent: ReadonlyMap<string, string>): Promise<Map<string, string>> {
  const [whole, items] = await Promise.all([
    prisma.botMemoryForget.findMany({ where: { botId }, select: { userUuid: true }, distinct: ['userUuid'] }),
    prisma.botMemoryItemForget.findMany({ where: { botId, droppedAt: null }, select: { userUuid: true }, distinct: ['userUuid'] }),
  ]);
  const named = [...(whole ?? []), ...(items ?? [])].flatMap(({ userUuid }) => userUuid ?? []);
  const kept = new Map(named.filter(isEmailId).map((address) => [storedPlayerId(address), address]));
  const unnamed = [...new Set(named.filter((id) => isMadeFromEmail(id) && !sent.has(id) && !kept.has(id)))];
  return new Map([...(await accountAddressesFor(unnamed)), ...kept]);
}

/**
 * Who is asking for what to forget. A bot server from before #505 knows some people only by their address, and asks about
 * some without sending it (the privacy check, a mood save): where the Brick's Forgets or an account hold the address, it is
 * named by it.
 * `sent` is what it sent in this very request, by saved id.
 */
export async function botServerAsker(botId: string, savedIds: boolean, sent: ReadonlyMap<string, string> = new Map()): Promise<BotServerAsker> {
  if (savedIds) return { savedIds };
  // Only extra names: a failed look-up leaves those Forgets waiting and never fails the save or the check that asked
  const known = await addressesForUnnamed(botId, sent).catch((error: unknown) => {
    console.error('Error looking up addresses for a Forget:', error instanceof Error ? error.message : 'unknown');
    return new Map<string, string>();
  });
  return { savedIds, emails: new Map([...known, ...sent]) };
}

/**
 * The addresses a Brick still holds that stand for one of these saved ids: what the release before #505 wrote while this
 * one was going out.
 */
export async function addressesStillKept(tx: MemoryTx, botId: string, savedIds: string[]): Promise<string[]> {
  const email = '^[^@[:space:]]+@[^@[:space:]]+$';
  const found = await tx.$queryRaw<{ ref: string }[]>`
    SELECT x."ref" FROM (
      SELECT "user_uuid" AS "ref" FROM "bots_memory" WHERE "bot_id" = ${botId}
      UNION SELECT "person_ref" FROM "bot_files" WHERE "bot_id" = ${botId}
      UNION SELECT unnest("seen_by") FROM "bot_files" WHERE "bot_id" = ${botId}
      UNION SELECT "row"->>'personRef' FROM "drive_trash" WHERE "bot_id" = ${botId}
      UNION SELECT jsonb_array_elements_text("row"->'seenBy') FROM "drive_trash" WHERE "bot_id" = ${botId} AND jsonb_typeof("row"->'seenBy') = 'array'
    ) x WHERE x."ref" ~ ${email}`;
  const wanted = new Set(savedIds);
  return found.flatMap(({ ref }) => (wanted.has(storedPlayerId(ref)) ? [ref] : []));
}

/**
 * The account a save writes on its row: an id, null to take the name off, undefined to leave the row as it is. A memory kept
 * under an id made from an address stays with the address: once another account has it, it no longer names the former one.
 * Otherwise whoever has it now could not see or forget what the Brick holds under it, and the former account would read on.
 */
export async function accountForSave(tx: MemoryTx, botId: string, userUuid: string, sent: string | null): Promise<string | null | undefined> {
  if (!isMadeFromEmail(userUuid)) return sent ?? undefined;
  const hasAddress = async (id: string) => {
    const account = await tx.user.findUnique({ where: { id }, select: { email: true, uuid: true } });
    return [account?.email, account?.uuid].some((ref) => !!ref && storedPlayerId(ref) === userUuid);
  };
  if (sent && (await hasAddress(sent))) return sent;
  const kept = (await tx.botsMemory.findUnique({ where: { botId_userUuid: { botId, userUuid } }, select: { userId: true } }))?.userId;
  if ((!sent && !kept) || (kept && (await hasAddress(kept)))) return undefined;
  // Nobody has the address now: the memory stays with the account it was made for, or nobody could see or forget it
  if (!(await accountAddressesFor([userUuid], tx)).has(userUuid)) return kept ? undefined : (sent ?? undefined);
  return kept ? null : undefined;
}

/**
 * A manager's Forget and a move of late rows touch several people's rows in no fixed order: they take this first, so they
 * take turns and Postgres never has to stop one of them.
 */
export const lockRowMoves = (tx: Pick<MemoryTx, '$executeRaw'>, botId: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`bots_memory_move:${botId}`}))`;

/** Whether two rows may be one person's: not where each names its own, different account. */
export const sameAccount = (a: { userId: string | null }, b: { userId: string | null }): boolean => !a.userId || !b.userId || a.userId === b.userId;

/** A row of another account that was set aside: the id it had, the id it has now, and the row. */
interface SetApart {
  from: string;
  to: string;
  rowId: number;
}

/** What a move did: the row of another account that was set apart. */
interface Moved {
  aside?: SetApart;
}

/**
 * Whose a memory written under `sentAs` is: the account its row names, or else the one with that address, now or (as its
 * own id) from before it changed. The migration works it out the same way.
 */
async function ownerOf(tx: MemoryTx, sentAs: string, row: { userId: string | null } | null): Promise<string | null> {
  if (row?.userId) return row.userId;
  const account = (await tx.user.findUnique({ where: { email: sentAs }, select: { id: true } })) ?? (await tx.user.findUnique({ where: { uuid: sentAs }, select: { id: true } }));
  return account?.id ?? null;
}

/** The id a row is set aside under: two of one account's rows under one address each keep their own. */
async function freeAsideId(tx: MemoryTx, botId: string, history: string, rowId: number): Promise<string> {
  const taken = await tx.botsMemory.findUnique({ where: { botId_userUuid: { botId, userUuid: history } }, select: { id: true } });
  return taken ? `${history}-${rowId}` : history;
}

/**
 * The rows kept as history under a saved id that a Forget under it may take a thing out of: never another account's. Where
 * the caller does not say whose Forget it is, it is that of the account whose row is under the id, or else of the one with
 * the address, or else of the only account the history names.
 */
async function historyRows(tx: MemoryTx, botId: string, userUuid: string, account?: string): Promise<Prisma.BotsMemoryWhereInput[]> {
  const prefix = earlierIdOf(userUuid);
  if (!prefix) return [];
  const rows = (owner: string | null): Prisma.BotsMemoryWhereInput[] => [{ userUuid: { startsWith: prefix }, OR: [{ userId: null }, ...(owner ? [{ userId: owner }] : [])] }];
  if (account) return rows(account);
  // Looked up only where there is an account's history to protect
  const named = await tx.botsMemory.findMany({ where: { botId, userUuid: { startsWith: prefix }, userId: { not: null } }, select: { userId: true }, distinct: ['userId'] });
  if (!named?.length) return rows(null);
  return rows((await accountOfSaved(tx, botId, userUuid)) ?? (named.length === 1 ? named[0].userId : null));
}

/** Whose a saved id is now: the account the row under it names, or else the account that holds its address. */
export async function accountOfSaved(db: MemoryTx, botId: string, userUuid: string): Promise<string | null> {
  const inUse = await db.botsMemory.findUnique({ where: { botId_userUuid: { botId, userUuid } }, select: { userId: true } });
  if (inUse?.userId) return inUse.userId;
  const address = (await accountAddressesFor([userUuid], db)).get(userUuid);
  const found = address ? ((await db.user.findUnique({ where: { email: address }, select: { id: true } })) ?? (await db.user.findUnique({ where: { uuid: address }, select: { id: true } }))) : null;
  return found?.id ?? null;
}

/** One memory row written under `sentAs`, whose account is `owner`, moves to `userUuid`, the saved id. */
async function moveLateRow(tx: MemoryTx, botId: string, sentAs: string, userUuid: string, late: Prisma.BotsMemoryGetPayload<object> | null, owner: string | null, keep?: number): Promise<Moved> {
  if (!late) return {};
  // Forgotten, and the bot server has not reported it yet: what arrived under their email goes, and is not moved in
  const everyone = await tx.botMemoryForget.findFirst({ where: { botId, reportedAt: null, userUuid: null }, select: { id: true } });
  if (everyone) {
    await tx.botsMemory.deleteMany({ where: { botId, userUuid: { in: [sentAs, userUuid] } } });
    return {};
  }
  const waiting = await tx.botMemoryForget.findMany({ where: { botId, reportedAt: null, userUuid: { in: [sentAs, userUuid] } }, select: { userUuid: true } });
  if (waiting.length > 0) {
    // A Forget of one person never takes another account's row. One under the address is of the row there; one under the
    // saved id alone is of the account that has the address now, where there is one
    const holder = waiting.some((one) => one.userUuid === sentAs) ? null : await ownerOf(tx, sentAs, null);
    const forgotten = holder ?? owner;
    await tx.botsMemory.deleteMany({ where: { botId, userUuid: { in: [sentAs, userUuid] }, OR: [{ userId: null }, ...(forgotten ? [{ userId: forgotten }] : [])] } });
    if (!late.userId || late.userId === forgotten) return {};
    // The row under the address is another account's: it is set apart, not moved onto the id that was forgotten
    const setAside = await freeAsideId(tx, botId, apartIdOf(userUuid, late.userId)!, late.id);
    await tx.botsMemory.update({ where: { id: late.id }, data: { userUuid: setAside, updatedAt: late.updatedAt } });
    return { aside: { from: sentAs, to: setAside, rowId: late.id } };
  }
  const kept = await tx.botsMemory.findUnique({ where: { botId_userUuid: { botId, userUuid } } });
  const userId = kept?.userId ?? owner;
  const isGuest = userId ? false : late.isGuest;
  if (!kept) {
    await tx.botsMemory.update({ where: { id: late.id }, data: { userUuid, userId, isGuest, updatedAt: late.updatedAt } });
    return {};
  }
  // The late row is its owner's, whether or not it names them
  const theirs = { ...late, userId: owner, isGuest: owner ? false : late.isGuest };
  const [newer, older] = late.updatedAt > kept.updatedAt ? [theirs, kept] : [kept, theirs];
  // Two accounts' rows are never made one: each keeps its own, the older as history
  const apart = !sameAccount(theirs, kept);
  if (apart || (newer.memories !== null && older.memories !== null)) {
    const history = (apart ? apartIdOf(userUuid, older.userId!) : earlierIdOf(userUuid))!;
    const setAside = await freeAsideId(tx, botId, history, older.id);
    // The older one first: it may be the one that holds the id in use
    await tx.botsMemory.update({ where: { id: older.id }, data: { userUuid: setAside, userId: apart ? older.userId : userId, isGuest: apart ? older.isGuest : isGuest, updatedAt: older.updatedAt } });
    await tx.botsMemory.update({
      where: { id: newer.id },
      data: {
        userUuid,
        userId: apart ? newer.userId : userId,
        isGuest: apart ? newer.isGuest : isGuest,
        ...(apart
          ? {}
          : {
              userName: newer.userName ?? older.userName,
              emotions: (newer.emotions ?? older.emotions ?? Prisma.DbNull) as Prisma.InputJsonValue,
              lastEmotionUpdate: newer.lastEmotionUpdate ?? older.lastEmotionUpdate,
            }),
        updatedAt: newer.updatedAt,
      },
    });
    return apart ? { aside: { from: older.id === late.id ? sentAs : userUuid, to: setAside, rowId: older.id } } : {};
  }
  // One row of the two is left. Where somebody picked the late one, it is the one, so picking it again finds it
  const [stays, goes] = late.id === keep ? [late.id, kept.id] : [kept.id, late.id];
  // The one that goes is removed first: it may be the one that holds the id in use
  await tx.botsMemory.delete({ where: { id: goes } });
  await tx.botsMemory.update({
    where: { id: stays },
    data: {
      userUuid,
      userId,
      isGuest,
      userName: newer.userName ?? older.userName,
      memories: (newer.memories ?? older.memories ?? Prisma.DbNull) as Prisma.InputJsonValue,
      emotions: (newer.emotions ?? older.emotions ?? Prisma.DbNull) as Prisma.InputJsonValue,
      lastEmotionUpdate: newer.lastEmotionUpdate ?? older.lastEmotionUpdate,
      updatedAt: newer.updatedAt,
    },
  });
  return {};
}

/**
 * The Forgets of single things kept under `from` move to `to`, the newer where both have one. `tell`: the bot server hears
 * them again under `to`; a row set apart is one it never holds, so there they count as dropped.
 */
async function moveItemForgets(tx: MemoryTx, botId: string, from: string, to: string, tell: boolean): Promise<void> {
  await tx.$executeRaw`INSERT INTO "bot_memory_item_forgets" AS t ("id", "bot_id", "user_uuid", "item_key", "kind", "created_at", "dropped_at")
    SELECT gen_random_uuid()::text, "bot_id", ${to}, "item_key", "kind", "created_at", CASE WHEN ${tell}::boolean THEN "dropped_at" ELSE COALESCE("dropped_at", "created_at") END
    FROM "bot_memory_item_forgets" WHERE "bot_id" = ${botId} AND "user_uuid" = ${from}
    ON CONFLICT ("bot_id", "user_uuid", "item_key") DO UPDATE SET "created_at" = GREATEST(t."created_at", EXCLUDED."created_at"), "dropped_at" = CASE WHEN ${tell}::boolean THEN NULL ELSE t."dropped_at" END`;
  await tx.botMemoryItemForget.deleteMany({ where: { botId, userUuid: from } });
}

/** What was forgotten under `userUuid` is taken out of these rows, not only hidden when they are read. */
async function stripForgotten(tx: MemoryTx, botId: string, userUuid: string, rows: Prisma.BotsMemoryWhereInput): Promise<void> {
  const keys = await tx.botMemoryItemForget.findMany({ where: { botId, userUuid }, select: { userUuid: true, itemKey: true, createdAt: true } });
  if (keys.length === 0) return;
  const found = await tx.botsMemory.findMany({ where: { botId, ...rows }, select: { id: true } });
  await lockRows(tx, found.map((row) => row.id));
  for (const row of await tx.botsMemory.findMany({ where: { id: { in: found.map((one) => one.id) } }, select: { id: true, memories: true, updatedAt: true } })) {
    if (!row.memories) continue;
    await tx.botsMemory.update({ where: { id: row.id }, data: { memories: (withoutForgotten(row.memories, keys) ?? Prisma.DbNull) as Prisma.InputJsonValue, updatedAt: row.updatedAt } });
  }
}

/**
 * Memory rows and things forgotten that the release before #505 wrote under an email while this one was going out move to the
 * saved id, before anything is read or written for the Brick. Somebody with a whole Forget still on its way keeps no row.
 * Where both ids have a row with memory, the newer is used and the older is kept as history; where only one has, it is kept
 * with the newer mood, so an emotions-only save never hides what was remembered. It throws when it cannot: whoever is about to write
 * or forget must not go on as if the rows had moved. `keep` is a row somebody picked: where two become one, it is the one.
 * Where that row was one of those moved, the answer is whose it was, even where the move removed it.
 */
export async function adoptEmailRows(botId: string, keep?: number): Promise<string | null> {
  const email = '^[^@[:space:]]+@[^@[:space:]]+$';
  const found = await prisma.$queryRaw<{ id: string }[]>`SELECT "user_uuid" AS "id" FROM "bots_memory" WHERE "bot_id" = ${botId} AND "user_uuid" ~ ${email}
    UNION SELECT "user_uuid" FROM "bot_memory_item_forgets" WHERE "bot_id" = ${botId} AND "user_uuid" ~ ${email}`;
  // Only what the routes take for an email: the database counts fewer kinds of space, and an id that is not moved must not fail the rest
  const late = (found ?? []).filter(({ id }) => storedPlayerId(id) !== id);
  if (late.length === 0) return null;
  let keptOwner: string | null = null;
  await prisma.$transaction(async (tx) => {
    keptOwner = null;
    if (await purgedUnderLock(tx, botId)) return;
    await lockRowMoves(tx, botId);
    await lockPeople(tx, botId, late.flatMap(({ id }) => [id, storedPlayerId(id)]));
    for (const { id: sentAs } of late) {
      const userUuid = storedPlayerId(sentAs);
      const row = await tx.botsMemory.findUnique({ where: { botId_userUuid: { botId, userUuid: sentAs } } });
      const owner = await ownerOf(tx, sentAs, row);
      if (row && row.id === keep) keptOwner = owner;
      const { aside } = await moveLateRow(tx, botId, sentAs, userUuid, row, owner, keep);
      // A row of another account keeps the Forgets it had, and they reach nobody else
      if (aside) await moveItemForgets(tx, botId, aside.from, aside.to, false);
      if (aside?.from !== sentAs) {
        // Where the saved id is another account's, these Forgets never reach it: they wait apart, and no bot server hears them
        const holder = await tx.botsMemory.findUnique({ where: { botId_userUuid: { botId, userUuid } }, select: { userId: true } });
        if (owner && holder && !sameAccount({ userId: owner }, holder)) {
          const apart = apartIdOf(userUuid, owner)!;
          await moveItemForgets(tx, botId, sentAs, apart, false);
          await stripForgotten(tx, botId, apart, { userUuid: apart, userId: owner });
        } else {
          // Told to the bot server again under the id in use
          await moveItemForgets(tx, botId, sentAs, userUuid, true);
        }
      }
      // What is forgotten is taken out of what was moved in, not only hidden when it is read
      await stripForgotten(tx, botId, userUuid, { OR: [{ userUuid }, ...(await historyRows(tx, botId, userUuid))] });
      if (aside) await stripForgotten(tx, botId, aside.to, { id: aside.rowId });
    }
  }, { timeout: 70_000, maxWait: 10_000 });
  return keptOwner;
}

/**
 * The bot server reports what it dropped. Ids of other bots are ignored. The Forget itself stays.
 * `dropped` carries the `at` of each notice it acted on: a Forget said again after that moment (a newer `createdAt`) was not in the notice,
 * so it is not marked dropped and is handed out again. An id sent without its `at` (an older bot server) is acknowledged as before.
 */
export async function acknowledgeItemForgets(botId: string, ids: string[], dropped: { id: string; at: number }[] = []): Promise<number> {
  const seen = new Map(dropped.map((one) => [one.id, one.at]));
  const plain = ids.filter((id) => !seen.has(id));
  if (plain.length === 0 && seen.size === 0) return 0;
  const now = new Date();
  let total = 0;
  if (plain.length > 0) total += (await prisma.botMemoryItemForget.updateMany({ where: { botId, id: { in: plain }, droppedAt: null }, data: { droppedAt: now } })).count;
  for (const [id, at] of seen) {
    total += (await prisma.botMemoryItemForget.updateMany({ where: { botId, id, droppedAt: null, createdAt: { lte: new Date(at) } }, data: { droppedAt: now } })).count;
  }
  return total;
}

/** A save from the bot server, without what these people forgot: one read for all of them. */
export async function withoutForgottenFor<T extends { userUuid: string; memories?: unknown }>(botId: string, entries: T[]): Promise<T[]> {
  if (entries.length === 0) return entries;
  const forgotten = await forgottenFor(botId, [...new Set(entries.map((entry) => entry.userUuid))].map((userUuid) => ({ userUuid, userId: null })));
  if (forgotten.size === 0) return entries;
  return entries.map((entry) => {
    const keys = forgotten.get(entry.userUuid);
    return keys && entry.memories ? { ...entry, memories: withoutForgotten(entry.memories, keys) } : entry;
  });
}

/** The same, for the one memory an immediate save carries. */
export async function withoutForgottenOne(botId: string, userUuid: string, memories: unknown): Promise<unknown> {
  if (!memories) return memories;
  const keys = (await forgottenFor(botId, [{ userUuid, userId: null }])).get(userUuid);
  return keys ? withoutForgotten(memories, keys) : memories;
}
