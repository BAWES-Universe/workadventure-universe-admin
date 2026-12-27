import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { fileRowsWithCopy, LISTS_HOLD_DAYS } from '@/lib/brick-files';
import { FORGET_NOTE_KEPT_MS, lockPeople, onDatabaseClock, type ForgetsHeard } from '@/lib/bot-memory-person';
import { purgedUnderLock } from '@/lib/brick-purge-lock';
import { isEmailId, nameForBotServer, storedPlayerId, type BotServerAsker } from './player-id';

/**
 * Bot chat telemetry (#435, stored as hide-conversations). A universe can switch its bots' chat telemetry off: Orbit
 * then shows nobody a transcript or what a bot remembers, and the bot server sends none of it to PostHog or Sentry.
 * Bots always save their chats and remember people exactly as before (#514); this only decides where the text goes.
 *
 * Each bot follows its universe unless its managers pick Private or Normal. A universe that hides them wins: a
 * manager cannot loosen it. Everything starts off, so nothing changes until an owner switches it on.
 */
export type BotPrivacyChoice = 'follow' | 'private' | 'normal';

export const BOT_PRIVACY_CHOICES: readonly BotPrivacyChoice[] = ['follow', 'private', 'normal'];

export interface BotPrivacy {
  /** The universe the bot lives in hides bot conversations. */
  universeHides: boolean;
  /** What this bot's managers picked. */
  choice: BotPrivacyChoice;
  /** The answer: hide this bot's conversations and memory. */
  hidden: boolean;
}

/** The stored per-bot value (null follows the universe) as the name the pages use. */
export function choiceOf(stored: boolean | null | undefined): BotPrivacyChoice {
  if (stored === true) return 'private';
  if (stored === false) return 'normal';
  return 'follow';
}

/** The stored value for a choice. */
export function storedFor(choice: BotPrivacyChoice): boolean | null {
  if (choice === 'private') return true;
  if (choice === 'normal') return false;
  return null;
}

export function resolveBotPrivacy(universeHides: boolean, stored: boolean | null | undefined): BotPrivacy {
  return { universeHides, choice: choiceOf(stored), hidden: universeHides || stored === true };
}

/**
 * Does this bot hide its conversations? null when the bot no longer exists: its leftovers are shown as they always
 * were, since there is no universe to ask. A Brick (game #1992) has no universe either, and what it wrote is its owner's:
 * it is always hidden.
 */
export async function loadBotPrivacy(botId: string): Promise<BotPrivacy | null> {
  const bot = await prisma.bot.findUnique({
    where: { id: botId },
    select: { hideConversations: true, room: { select: { world: { select: { universe: { select: { hideBotConversations: true } } } } } } },
  });
  if (!bot) return null;
  if (!bot.room) return resolveBotPrivacy(false, true);
  return resolveBotPrivacy(bot.room.world.universe.hideBotConversations, bot.hideConversations);
}

/**
 * A bot that hides its conversations is moved to a room whose universe does not hide them: without help it would stop
 * being hidden and show what it wrote before (transcripts and memory belong to the bot, not to the room). True when
 * the move must also set the bot to Private, so the move changes nothing about who can read what it already wrote.
 * A manager can still pick Normal afterwards, on purpose.
 */
export async function mustStayPrivateAfterMove(botId: string, newRoomId: string): Promise<boolean> {
  const [current, target] = await Promise.all([
    loadBotPrivacy(botId),
    prisma.room.findUnique({
      where: { id: newRoomId },
      select: { world: { select: { universe: { select: { hideBotConversations: true } } } } },
    }),
  ]);
  if (!current?.hidden || !target) return false;
  return !target.world.universe.hideBotConversations && current.choice !== 'private';
}

/** Is this bot hidden? A bot that is gone is not. */
export async function isBotHidden(botId: string): Promise<boolean> {
  return (await loadBotPrivacy(botId))?.hidden === true;
}

/**
 * The filter for bots that hide their conversations: their own choice is Private, or their universe hides them. A Brick
 * (game #1992, no room) always hides them, as loadBotPrivacy says.
 */
const HIDING_BOTS: Prisma.BotWhereInput = {
  OR: [{ hideConversations: true }, { roomId: null }, { room: { world: { universe: { hideBotConversations: true } } } }],
};

/** Every bot that hides its conversations, for the pages that list across bots. */
export async function hiddenBotIds(): Promise<string[]> {
  const bots = await prisma.bot.findMany({ where: HIDING_BOTS, select: { id: true } });
  return bots.map((bot) => bot.id);
}

/**
 * Held while bots are deleted with their files: of two that share a stored file and are deleted at the same moment, the
 * second then sees the first one's rows gone and queues the file. One lock for all of them: a lock per file could run a
 * large delete out of Postgres's lock table. Taken before any bot's row, so two deletes never wait on each other.
 */
export const BOT_FILES_DELETE_LOCK = Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended('bot-files-delete', 0))`;

/**
 * The stored files people sent these bots that no other row names, so they can leave the uploader with the bots: sent in a
 * direct message (the bot server uploads a copy of its own for each), and in no row that stays, whoever's it is: the
 * release before never removed a room bot's files, so anything that may still be opened is kept. One that somebody's list
 * of what was shared in a nearby chat names (game #1424) is asked for too, but waits on the removal list while a list names
 * it, for LISTS_HOLD_DAYS at most: looked at when it is handed out, not now, so an entry that arrives later still holds it
 * and one that goes later frees it. A stored file is known by the uploader's id, in its own column or at the end of a kept
 * link to the uploader, as the removal list reads it (pendingFileRemovals). A file sent in a nearby chat was seen by the
 * others there, so it stays. For room bots only, whose files stayed in storage before: deleting a Brick, or one file sent
 * to it, asks for what was sent (lib/brick-purge.ts, lib/brick-files.ts).
 */
export function filesOnlyTheseBotsHold(botIds: string[]): Prisma.Sql {
  const ids = Prisma.join(botIds);
  // NOT EXISTS, which Postgres joins: a NOT IN list too long for its working memory is searched again for every file
  return Prisma.sql`FROM ${fileRowsWithCopy()} f
    WHERE f."bot_id" IN (${ids}) AND f."source" = 'person' AND f."chat_kind" = 'dm' AND f."file_id" IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM ${fileRowsWithCopy()} k
        WHERE k."file_id" = f."file_id" AND NOT (k."bot_id" IN (${ids}) AND k."chat_kind" = 'dm'))`;
}

/** What is deleted: one bot, or a room, world or universe with the bots in it. */
export type DeletedWithBots = { id: string } | { roomId: string } | { worldId: string } | { universeId: string };

/**
 * Locks what is being deleted and says which bots go with it. These are the bots the delete really takes: until the
 * transaction ends none of them can be moved away, and none can be moved in or added.
 */
async function lockBotsToDelete(tx: Prisma.TransactionClient, what: DeletedWithBots): Promise<string[]> {
  const idsOf = (rows: { id: string }[]) => rows.map((row) => row.id);
  if ('id' in what) return idsOf(await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "bots" WHERE "id" = ${what.id} FOR UPDATE`);

  const rooms =
    'roomId' in what
      ? Prisma.sql`SELECT "id" FROM "rooms" WHERE "id" = ${what.roomId}`
      : 'worldId' in what
        ? Prisma.sql`SELECT "id" FROM "rooms" WHERE "world_id" = ${what.worldId}`
        : Prisma.sql`SELECT r."id" FROM "rooms" r JOIN "worlds" w ON w."id" = r."world_id" WHERE w."universe_id" = ${what.universeId}`;
  const botsInThem = Prisma.sql`SELECT "id" FROM "bots" WHERE "room_id" IN (${rooms}) FOR UPDATE`;
  // The bots there now come first: a move holds its bot and then asks for the new room, so taking the rooms first would
  // deadlock with a move from one of these rooms to another
  await tx.$queryRaw(botsInThem);
  // Then the rooms and after them what holds them, as a rename takes them (lib/room-wam.ts), so neither waits for the other.
  // With the parents held, nothing is moved or added into them
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "rooms" WHERE "id" IN (${rooms}) ORDER BY "id" FOR UPDATE`);
  if ('universeId' in what) {
    await tx.$queryRaw`SELECT 1 FROM "worlds" WHERE "universe_id" = ${what.universeId} ORDER BY "id" FOR UPDATE`;
    await tx.$queryRaw`SELECT 1 FROM "universes" WHERE "id" = ${what.universeId} FOR UPDATE`;
  } else if ('worldId' in what) {
    await tx.$queryRaw`SELECT 1 FROM "worlds" WHERE "id" = ${what.worldId} FOR UPDATE`;
  }
  // And any room added while its parent was not held yet
  if (!('roomId' in what)) await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "rooms" WHERE "id" IN (${rooms}) ORDER BY "id" FOR UPDATE`);
  // Read again: now also with a bot that was moved in while the locks were being taken
  return idsOf(await tx.$queryRaw<{ id: string }[]>(botsInThem));
}

/**
 * Delete a bot, or a room, world or universe that holds bots, together with what is kept for those bots by their id (#512):
 * transcripts, memory, Forget marks, metrics and test results. None of it is tied to the bot row, so deleting only the bot
 * would leave it for good, with nothing to show it or say it was hidden. The database takes a bot's file rows with the bot,
 * so the files people sent it that nobody else still has (see filesOnlyTheseBotsHold) are first written to the list the bot
 * server takes out of the uploader from. All of it goes in the same transaction as the delete.
 *
 * `what` says what is deleted, `remove` is the delete itself, run in that transaction.
 *
 * Nothing in Orbit deletes an account today. When something does, it goes through here too: the database takes the
 * account's universes (with their room bots) and its Bricks (game #1992, `{ ownerId }`) with it, and their chats
 * and memory would stay behind as above.
 * It must also call forgetReportWordsOf (lib/brick-reports.ts) with the account's User.uuid (the game's id for the person, never User.id):
 * the words that person sent with notes to the Universe team.
 */
export async function deleteWithBotData<T>(what: DeletedWithBots, remove: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  // A bot that came in while the locks were being taken and is moved again can cross this delete (the move holds the bot and
  // asks for a room held here). The database then ends one of the two; where it is this one, nothing was deleted: go again
  for (let again = 0; ; again++) {
    try {
      return await deleteOnce(what, remove);
    } catch (error) {
      if (again >= 2 || !isDeadlock(error)) throw error;
    }
  }
}

/** Whether the database ended the transaction as the loser of a deadlock. */
function isDeadlock(error: unknown): boolean {
  const { code, meta, message } = (error ?? {}) as { code?: unknown; meta?: unknown; message?: unknown };
  return code === 'P2034' || /40P01|deadlock detected/i.test(`${JSON.stringify(meta ?? '')} ${String(message ?? '')}`);
}

function deleteOnce<T>(what: DeletedWithBots, remove: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw(BOT_FILES_DELETE_LOCK);
      // The bots' rows are locked: this also waits for any save that holds one (botStands), so what that save wrote is there to delete
      const ids = await lockBotsToDelete(tx, what);
      if (ids.length === 0) return remove(tx);
      await tx.$executeRaw`INSERT INTO "bot_file_removal_queue" ("id", "bot_id", "bucket", "file_id", "held_for", "waits_for_lists", "lists_hold_until")
        SELECT gen_random_uuid()::text, f."bot_id", f."bucket", f."file_id", f."sender", true, (now() AT TIME ZONE 'utc') + ${LISTS_HOLD_DAYS} * interval '1 day' ${filesOnlyTheseBotsHold(ids)}
        ORDER BY f."bucket", f."file_id"
        ON CONFLICT DO NOTHING`;
      const removed = await remove(tx);
      const botIdIn = { botId: { in: ids } };
      await tx.botsConversation.deleteMany({ where: botIdIn });
      await tx.botsMemory.deleteMany({ where: botIdIn });
      await tx.botMemoryForget.deleteMany({ where: botIdIn });
      // After the Forgets: the database notes each one as it goes (#1212)
      await tx.botMemoryForgetDone.deleteMany({ where: botIdIn });
      await tx.botMemoryItemForget.deleteMany({ where: botIdIn });
      await tx.botsMetric.deleteMany({ where: botIdIn });
      await tx.botsTestResult.deleteMany({ where: botIdIn });
      return removed;
    },
    // A large universe has many rows to go, and a save that holds a bot's row is waited for
    { timeout: 120_000, maxWait: 10_000 },
  );
}

/** What a hidden bot may still tell a human: how many people it remembers and when that last changed. No text, no names. */
export async function memoryTally(botId: string): Promise<{ people: number; lastUpdated: number | null }> {
  const tally = await prisma.botsMemory.aggregate({ where: { botId }, _count: { _all: true }, _max: { updatedAt: true } });
  return { people: tally._count._all, lastUpdated: tally._max.updatedAt?.getTime() ?? null };
}

export interface Forgetting {
  everyone: boolean;
  userUuids: Set<string>;
  rows: { id: string; userUuid: string | null; number?: number | null }[];
}

/**
 * How long a Forget made before #493 stays after the bot server was told. Those rows were stamped with `reportedAt`
 * when first sent and removed a minute later. A Forget made now is never stamped and never removed by time: it stays
 * until the bot server says it dropped it (see acknowledgeForgets), so an Orbit that could not be reached for a while
 * cannot lose it.
 */
export const FORGET_GRACE_MS = 60_000;

/** The notes of reported Forgets that have had their time go: run by a timer (lib/forget-notes-sweep.ts), never inside a report. */
export async function sweepForgetNotes(asOf: number = performance.now()): Promise<number> {
  await moveLateEmailChats();
  const { count } = await prisma.botMemoryForgetDone.deleteMany({ where: { doneAt: { lt: await onDatabaseClock(prisma, asOf - FORGET_NOTE_KEPT_MS) } } });
  return count;
}

/**
 * A chat an Orbit from before the saved ids wrote under an email while this one was coming up moves to the saved id
 * (#505), closed where it started if still open. A later save by that person does the same; this is for one who never returns.
 * It moves what the move itself did: an id with a space the database does not count is no email to the routes, so it stays,
 * and a chat that names no account gets the one with that address.
 */
async function moveLateEmailChats(): Promise<void> {
  await prisma.$executeRaw`UPDATE "bots_conversations_recent" c
    SET "user_uuid" = 'unverified-' || left(encode(sha256(convert_to(c."user_uuid", 'UTF8')), 'hex'), 32),
        "user_id" = COALESCE(c."user_id", (SELECT u."id" FROM "users" u WHERE u."email" = c."user_uuid" OR u."uuid" = c."user_uuid" ORDER BY (u."email" = c."user_uuid") DESC NULLS LAST LIMIT 1)),
        "ended_at" = CASE WHEN c."ended_at" = c."started_at" THEN c."started_at" + interval '1 millisecond' ELSE c."ended_at" END
    WHERE c."user_uuid" ~ '^[^@[:space:]]+@[^@[:space:]]+$'
      AND c."user_uuid" !~ U&'[\\00A0\\1680\\2000-\\200A\\2028\\2029\\202F\\205F\\3000\\FEFF]'`;
}

/** A row stamped by an older Orbit whose minute is over. Rows without a stamp are never old. */
function isStaleLegacyForget(row: { reportedAt: Date | null }, now: number): boolean {
  return !!row.reportedAt && now - row.reportedAt.getTime() > FORGET_GRACE_MS;
}

/** Who these rows name: as written, and by saved id, since the release before #505 may write one under an email. */
const namedBy = (rows: { userUuid: string | null }[]): Set<string> =>
  new Set(rows.flatMap(({ userUuid }) => (userUuid === null ? [] : [userUuid, storedPlayerId(userUuid)])));

/**
 * The people this bot has been asked to forget (#435). The bot server asks every 30 seconds (the privacy answer) and
 * hears it again with each memory save, and every save skips these people. A row stays until the bot server reports
 * it dropped them (POST /api/bots/memory/:id/forgotten), however long Orbit was unreachable in between, so the bot can
 * never save them back before it has forgotten them. Reading changes nothing. The one exception is a row an older
 * Orbit had already stamped as told: it keeps its own minute and is removed after it, as it always was.
 *
 * There is deliberately no expiry for the others (#493: never on a timer, that is what let a person be saved back after
 * Orbit was out of reach). A bot server older than the route never reports, so until it is updated a forgotten person
 * who talks to the bot again is not saved; the game release that reports follows this one right away and clears the rows.
 */
export async function takeForgets(botId: string): Promise<Forgetting> {
  const now = Date.now();
  const rows = await prisma.botMemoryForget.findMany({ where: { botId }, select: { id: true, userUuid: true, reportedAt: true } });
  const stale = rows.filter((row) => isStaleLegacyForget(row, now));
  if (stale.length > 0) {
    await prisma.botMemoryForget.deleteMany({ where: { id: { in: stale.map((row) => row.id) } } });
  }
  const live = rows.filter((row) => !stale.includes(row));
  return {
    everyone: live.some((row) => row.userUuid === null),
    userUuids: namedBy(live),
    rows: live.map((row) => ({ id: row.id, userUuid: row.userUuid })),
  };
}

/**
 * The bot server reports the Forgets it dropped from memory, by row id. Only then is a row removed. Ids of other bots
 * or rows that are already gone are ignored, so a repeated report is harmless. Returns how many of those rows it removed.
 * One Forget may be kept under an email and under the saved id made from it (#505). A bot server that reports the email one
 * has done both, so the saved id's goes too, unless that one was asked for later.
 * The database notes each row that goes (botMemoryForgetDone, its trigger's migration), so a save that was checked while it
 * still waited is not written afterwards, whichever Orbit took the report.
 */
export async function acknowledgeForgets(botId: string, ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  // Together: were the email one gone and its twin left, the same report sent again could no longer tell that they were one
  return prisma.$transaction(
    async (tx) => {
      // A Brick that is being purged is waited for, so this and the purge never cross
      await purgedUnderLock(tx, botId);
      let removed = 0;
      const reported = new Set(ids);
      // In parts: one report can carry every Forget a bot was sent, more than one statement takes
      for (let from = 0; from < ids.length; from += 500) {
        const part = ids.slice(from, from + 500);
        const told = (await tx.botMemoryForget.findMany({ where: { botId, id: { in: part } }, select: { userUuid: true, number: true } })) ?? [];
        const { count } = await tx.botMemoryForget.deleteMany({ where: { botId, id: { in: part } } });
        removed += count;
        // By their numbers, the order they were put down in: a time is read before the insert, so it can say otherwise
        const twins = told.flatMap(({ userUuid, number }) => (userUuid && isEmailId(userUuid) && number != null ? [{ userUuid: storedPlayerId(userUuid), number: { lte: number } }] : []));
        if (twins.length === 0) continue;
        // A twin that was reported too, and would have gone with a later part, is counted here: by what this delete took, as
        // another report at the same moment may take the same one
        const found = (await tx.botMemoryForget.findMany({ where: { botId, OR: twins }, select: { id: true } })) ?? [];
        const doubles = found.map(({ id }) => id).filter((id) => reported.has(id));
        if (doubles.length > 0) removed += (await tx.botMemoryForget.deleteMany({ where: { botId, id: { in: doubles } } })).count;
        await tx.botMemoryForget.deleteMany({ where: { botId, OR: twins } });
      }
      return removed;
    },
    // It may have to wait for a purge that is running, which has up to a minute
    { timeout: 70_000, maxWait: 10_000 },
  );
}

/**
 * Takes out of the saved memory the people a Forget asked for after a save had checked, among the ones that save just
 * wrote. The save checks who was forgotten once and then writes people one by one, so a Forget pressed in between
 * would be written back. Reads the rows as they are. Returns how many people it removed.
 */
export async function dropForgottenFrom(botId: string, written: string[]): Promise<number> {
  if (written.length === 0) return 0;
  if ((await forgottenAmong(prisma, botId, written)).length === 0) return 0;
  // Looked at again under the lock a save takes: a Forget reported since, with a fresh save after it, leaves that row alone
  return prisma.$transaction(
    async (tx) => {
      await lockPeople(tx, botId, written);
      const drop = await forgottenAmong(tx, botId, written);
      if (drop.length > 0) await tx.botsMemory.deleteMany({ where: { botId, userUuid: { in: drop } } });
      return drop.length;
    },
    { timeout: 70_000, maxWait: 10_000 },
  );
}

/** Which of these a Forget waits for right now. */
async function forgottenAmong(db: Pick<Prisma.TransactionClient, 'botMemoryForget'>, botId: string, userUuids: string[]): Promise<string[]> {
  const now = Date.now();
  const rows = await db.botMemoryForget.findMany({ where: { botId }, select: { userUuid: true, reportedAt: true } });
  const live = rows.filter((row) => !isStaleLegacyForget(row, now));
  const everyone = live.some((row) => row.userUuid === null);
  const forgotten = namedBy(live);
  return userUuids.filter((userUuid) => everyone || forgotten.has(userUuid));
}

/**
 * For a bot server that numbers Forgets (`from`: what it sent): the waiting ones, and the reported ones it has not heard, so
 * that one another bot server reported still reaches it. `heard` is the highest number it has once it applied them, read in
 * the same look as the rows (numbers of one Brick show in order, see lockForgetNumbers).
 */
export async function forgetsNotHeard(botId: string, asker: BotServerAsker, from: ForgetsHeard): Promise<{ forget?: ReturnType<typeof forgetNotice>; heard: number }> {
  // Drops what is stale among the old kind, as every other look does
  await takeForgets(botId);
  const later = 'number' in from ? { number: { gt: from.number } } : { doneAt: { gte: await onDatabaseClock(prisma, from.since) } };
  const select = { id: true, userUuid: true, number: true };
  const [waiting, reported, top] = await prisma.$transaction(
    [
      prisma.botMemoryForget.findMany({ where: { botId }, select }),
      prisma.botMemoryForgetDone.findMany({ where: { botId, ...later }, select }),
      prisma.botMemoryForgetDone.aggregate({ where: { botId }, _max: { number: true } }),
    ],
    { isolationLevel: 'RepeatableRead' },
  );
  const rows = [...waiting, ...reported];
  const had = 'number' in from ? from.number : 0;
  let heard = Math.max(had, top._max.number ?? 0, ...waiting.map((row) => row.number ?? 0));
  // Where one cannot be named to this bot server yet, `heard` stays below it and whatever was reported comes again: a batch
  // would then never move past its first rows. So everything it can be told goes, as much as one report takes
  const unnamed = rows.some((row) => row.userUuid !== null && nameForBotServer(row.userUuid, asker) === undefined);
  const forget = forgetNotice({ everyone: rows.some((row) => row.userUuid === null), userUuids: namedBy(rows), rows }, asker, unnamed ? FORGET_REPORT_MAX : FORGET_BATCH);
  // Never past a notice left out of this answer (this bot server cannot be told it yet, or it waits for a later batch): a
  // later request gets it
  const told = new Set(forget?.rows.map((row) => row.id));
  for (const { id, number } of rows) {
    if (!told.has(id) && number != null) heard = Math.max(had, Math.min(heard, number - 1));
  }
  return { ...(forget ? { forget } : {}), heard };
}

/** The most whole-person Forgets one notice carries, and so the most the bot server acknowledges in one report. */
export const FORGET_BATCH = 500;

/** The most Forgets one report from a bot server may acknowledge (app/api/bots/memory/[id]/forgotten/route.ts). */
export const FORGET_REPORT_MAX = 20_000;

/**
 * What the bot server is told to forget, or nothing when nobody was. Each row comes with its id: the same Forget is
 * repeated until the bot server reports it dropped (see acknowledgeForgets), so the bot server applies a row once by
 * its id, and a second Forget of the same person is a new row it still applies (`userUuid` null is everyone). At most
 * FORGET_BATCH go at once (a clean-up can leave more, #511); the rest follow once these are reported. Saves skip all of
 * them meanwhile.
 */
export function forgetNotice(
  forgetting: Forgetting,
  asker: BotServerAsker,
  batch = FORGET_BATCH,
): { everyone: boolean; userUuids: string[]; rows: Forgetting['rows'] } | undefined {
  // A person who cannot be named to this bot server yet keeps their Forget, and their saves stay refused until then
  const nameFor = (userUuid: string) => nameForBotServer(userUuid, asker);
  const userUuids = [...new Set([...forgetting.userUuids].flatMap((userUuid) => nameFor(userUuid) ?? []))];
  const rows = forgetting.rows.flatMap((row) => {
    if (row.userUuid === null) return [row];
    const userUuid = nameFor(row.userUuid);
    return userUuid === undefined ? [] : [{ ...row, userUuid }];
  });
  if (!forgetting.everyone && userUuids.length === 0) return undefined;
  if (rows.length <= batch) return { everyone: forgetting.everyone, userUuids, rows };
  // Everyone first: it covers the rest. Then the lowest numbers, so what is heard can stop just short of the first one left out
  const told = [...rows]
    .sort((a, b) => Number(a.userUuid !== null) - Number(b.userUuid !== null) || (a.number ?? 0) - (b.number ?? 0))
    .slice(0, batch);
  return { everyone: forgetting.everyone, userUuids: [...new Set(told.flatMap((row) => (row.userUuid === null ? [] : [row.userUuid])))], rows: told };
}
