import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { fileIdsInRows, fileRowsWithCopy, REMOVAL_HOLD_DAYS } from '@/lib/brick-files';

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
 * The stored files people sent these bots that no other row still has, so they can leave the uploader with the bots:
 * sent in a direct message, and in no row that stays. One that somebody's list of what was shared in a nearby chat names
 * (game #1424) is asked for too, but waits on the removal list while a list names it, for REMOVAL_HOLD_DAYS at most: looked
 * at when it is handed out, not now, so an entry that arrives later still holds it and one that goes later frees it. A stored file is known by the uploader's id, in its own column or at the end of a kept link, as the removal list
 * reads it (pendingFileRemovals). A file sent in a nearby chat was seen by the others there, so it stays. For room bots
 * only, whose files stayed in storage before: deleting a Brick, or one file sent to it, asks for every copy
 * (lib/brick-purge.ts, lib/brick-files.ts), and a copy asked for waits while any bot's list still names it.
 */
export function filesOnlyTheseBotsHold(botIds: string[]): Prisma.Sql {
  const ids = Prisma.join(botIds);
  const stays = Prisma.sql`NOT ("bot_id" IN (${ids}) AND "chat_kind" = 'dm')`;
  return Prisma.sql`FROM ${fileRowsWithCopy()} f
    WHERE f."bot_id" IN (${ids}) AND f."source" = 'person' AND f."chat_kind" = 'dm' AND f."file_id" IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM (${fileIdsInRows(stays)}) AS "named" WHERE "named"."id" = f."file_id")`;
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
  // Then the rooms and what holds them, from the top, so nothing is moved or added into them
  if ('universeId' in what) {
    await tx.$queryRaw`SELECT 1 FROM "universes" WHERE "id" = ${what.universeId} FOR UPDATE`;
    await tx.$queryRaw`SELECT 1 FROM "worlds" WHERE "universe_id" = ${what.universeId} FOR UPDATE`;
  } else if ('worldId' in what) {
    await tx.$queryRaw`SELECT 1 FROM "worlds" WHERE "id" = ${what.worldId} FOR UPDATE`;
  }
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "rooms" WHERE "id" IN (${rooms}) FOR UPDATE`);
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
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw(BOT_FILES_DELETE_LOCK);
      // The bots' rows are locked: this also waits for any save that holds one (botStands), so what that save wrote is there to delete
      const ids = await lockBotsToDelete(tx, what);
      if (ids.length === 0) return remove(tx);
      await tx.$executeRaw`INSERT INTO "bot_file_removal_queue" AS q ("id", "bot_id", "bucket", "file_id", "held_until", "waits_for_lists")
        SELECT DISTINCT ON (f."bucket", f."file_id") gen_random_uuid()::text, f."bot_id", f."bucket", f."file_id",
          (now() AT TIME ZONE 'utc') + ${REMOVAL_HOLD_DAYS} * interval '1 day', true ${filesOnlyTheseBotsHold(ids)}
        ORDER BY f."bucket", f."file_id"
        ON CONFLICT ("bucket", "file_id") DO UPDATE SET "held_until" = COALESCE(q."held_until", EXCLUDED."held_until")`;
      const removed = await remove(tx);
      const botIdIn = { botId: { in: ids } };
      await tx.botsConversation.deleteMany({ where: botIdIn });
      await tx.botsMemory.deleteMany({ where: botIdIn });
      await tx.botMemoryForget.deleteMany({ where: botIdIn });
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
  rows: { id: string; userUuid: string | null }[];
}

/**
 * How long a Forget made before #493 stays after the bot server was told. Those rows were stamped with `reportedAt`
 * when first sent and removed a minute later. A Forget made now is never stamped and never removed by time: it stays
 * until the bot server says it dropped it (see acknowledgeForgets), so an Orbit that could not be reached for a while
 * cannot lose it.
 */
export const FORGET_GRACE_MS = 60_000;

/** A row stamped by an older Orbit whose minute is over. Rows without a stamp are never old. */
function isStaleLegacyForget(row: { reportedAt: Date | null }, now: number): boolean {
  return !!row.reportedAt && now - row.reportedAt.getTime() > FORGET_GRACE_MS;
}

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
    userUuids: new Set(live.flatMap((row) => (row.userUuid === null ? [] : [row.userUuid]))),
    rows: live.map((row) => ({ id: row.id, userUuid: row.userUuid })),
  };
}

/**
 * The bot server reports the Forgets it dropped from memory, by row id. Only then is a row removed. Ids of other bots
 * or rows that are already gone are ignored, so a repeated report is harmless. Returns how many rows it removed.
 */
export async function acknowledgeForgets(botId: string, ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const { count } = await prisma.botMemoryForget.deleteMany({ where: { botId, id: { in: ids } } });
  return count;
}

/**
 * Takes out of the saved memory the people a Forget asked for after a save had checked, among the ones that save just
 * wrote. The save checks who was forgotten once and then writes people one by one, so a Forget pressed in between
 * would be written back. Reads the rows as they are. Returns how many people it removed.
 */
export async function dropForgottenFrom(botId: string, written: string[]): Promise<number> {
  if (written.length === 0) return 0;
  const now = Date.now();
  const rows = await prisma.botMemoryForget.findMany({ where: { botId }, select: { userUuid: true, reportedAt: true } });
  const live = rows.filter((row) => !isStaleLegacyForget(row, now));
  const everyone = live.some((row) => row.userUuid === null);
  const forgotten = new Set(live.flatMap((row) => (row.userUuid === null ? [] : [row.userUuid])));
  const drop = written.filter((userUuid) => everyone || forgotten.has(userUuid));
  if (drop.length === 0) return 0;
  await prisma.botsMemory.deleteMany({ where: { botId, userUuid: { in: drop } } });
  return drop.length;
}

/** The most whole-person Forgets one notice carries, and so the most the bot server acknowledges in one report. */
export const FORGET_BATCH = 500;

/**
 * What the bot server is told to forget, or nothing when nobody was. Each row comes with its id: the same Forget is
 * repeated until the bot server reports it dropped (see acknowledgeForgets), so the bot server applies a row once by
 * its id, and a second Forget of the same person is a new row it still applies (`userUuid` null is everyone). At most
 * FORGET_BATCH go at once (a clean-up can leave more, #511); the rest follow once these are reported. Saves skip all of
 * them meanwhile.
 */
export function forgetNotice(forgetting: Forgetting): { everyone: boolean; userUuids: string[]; rows: Forgetting['rows'] } | undefined {
  if (!forgetting.everyone && forgetting.userUuids.size === 0) return undefined;
  if (forgetting.rows.length <= FORGET_BATCH) return { everyone: forgetting.everyone, userUuids: [...forgetting.userUuids], rows: forgetting.rows };
  // Everyone first: it covers the rest
  const rows = [...forgetting.rows.filter((row) => row.userUuid === null), ...forgetting.rows.filter((row) => row.userUuid !== null)].slice(0, FORGET_BATCH);
  return { everyone: forgetting.everyone, userUuids: [...new Set(rows.flatMap((row) => (row.userUuid === null ? [] : [row.userUuid])))], rows };
}
