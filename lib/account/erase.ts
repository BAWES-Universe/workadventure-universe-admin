import * as Sentry from '@sentry/nextjs';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { addNotice } from '@/lib/notices';
import { deleteBrick } from '@/lib/brick-delete';
import { purgeBrick, sweepPurges } from '@/lib/brick-purge';
import { emptyTrash } from '@/lib/drive-trash';
import { deleteWithBotData } from '@/lib/bot-privacy';
import { botStands } from '@/lib/brick-purge-lock';
import { addressesLast, lockForgetNumbers, lockPeople, lockRowMoves } from '@/lib/bot-memory-person';
import { stopComputerWork, stopJobFor } from '@/lib/computer';
import { retireFiles } from '@/lib/artifact-service';
import { retireLibraryFiles } from '@/lib/library-service';
import { deleteErasedFileRows, inStoredDeletes } from '@/lib/brick-files';
import { clearOffered } from '@/lib/ownership-offer-ends';
import { retireDiscoverOf } from '@/lib/discover';
import { artifactFiles } from '@/lib/artifact-storage';
import { eraseFactsOfPerson } from '@/lib/artifact-analytics/facts';
import { personHash } from '@/lib/artifact-analytics/identity';
import { ACCOUNT_DATA, GONE } from '@/lib/account/registry';
import { accountCode, personOf, signInCode, type Person } from '@/lib/account/ids';
import { ADMINISTRATOR_STAYS, sharedThings, type Paused } from '@/lib/account/leaving';
import { isSetAsideId, storedPlayerId } from '@/lib/player-id';
import { isSuperAdmin } from '@/lib/super-admin';
import { queueCleanups, type Cleanup } from '@/lib/account/cleanup';
import { accountStore } from '@/lib/account/file-store';

/**
 * Erasing an account once its days to change one's mind are over (Orbit #509).
 *
 * Every step can be run again: a step that fails, or has to wait, leaves the account to be picked up by a later sweep, which
 * starts from the top. Who the person was (every id their rows are kept under) is written on the request before the first row
 * goes, so a second run finds the same rows. From the first run on, "Keep my account" is over.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long one run holds an account before another may try it. */
const HOLD_MS = 30 * 60_000;
const ACTIVE_JOBS = ['queued', 'running', 'waiting'];

export type Erased = 'erased' | 'held' | 'waiting' | 'skipped' | 'failed';

interface Progress extends Paused {
  person?: Person;
  /** Whether what has to be called outside has been written down. */
  queued?: boolean;
  /** When the first erasure began (ms). A restored backup brings it from the list of erased accounts. */
  cutoff?: number;
}

/** What is made outside after this moment is not this erasure's: a chat account opened since, above all. */
type Cutoff = Progress & { cutoff: number };

type Delegate = { deleteMany: (args: Record<string, unknown>) => Promise<unknown>; updateMany: (args: Record<string, unknown>) => Promise<unknown> };
const delegate = (model: string): Delegate => (prisma as unknown as Record<string, Delegate>)[model[0].toLowerCase() + model.slice(1)];

export async function eraseAccount(userId: string, now: Date = new Date()): Promise<Erased> {
  // Claimed by moving its next try on, so two Orbits never erase the same account at once
  const claimed = await prisma.accountDeletion.updateMany({
    where: { userId, dueAt: { lte: now }, OR: [{ nextTryAt: null }, { nextTryAt: { lte: now } }] },
    data: { nextTryAt: new Date(now.getTime() + HOLD_MS), attempts: { increment: 1 } },
  });
  if (claimed.count !== 1) return 'skipped';
  try {
    return await run(userId, now);
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 200) : 'unknown';
    Sentry.captureException(error, { tags: { area: 'account', step: 'erase' } });
    console.error('[Account] An account could not be erased, will try again:', message);
    await prisma.accountDeletion.updateMany({ where: { userId }, data: { lastError: message } });
    return 'failed';
  }
}

async function run(userId: string, now: Date): Promise<Erased> {
  const request = await prisma.accountDeletion.findUnique({ where: { userId } });
  if (!request) return 'skipped';
  if (request.status === 'waiting') {
    // Checked again at the final step: somebody can have joined something of theirs, or listed their address as an administrator's,
    // during the wait (or since the backup that brought the account back)
    const account = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
    if (isSuperAdmin(account?.email ?? null)) return hold(userId, ADMINISTRATOR, now);
    // Looked at under the lock a join takes too (lib/universe-members.ts), so nobody gets in between the look and the start
    const started = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "users" WHERE "id" = ${userId} FOR UPDATE`;
      const shared = await sharedThings(userId, tx);
      if (shared.length > 0) return { shared, count: 0 };
      return { shared, ...(await tx.accountDeletion.updateMany({ where: { userId, status: 'waiting', dueAt: { lte: now } }, data: { status: 'erasing' } })) };
    });
    if (started.shared.length > 0) return hold(userId, sharedHold(started.shared.map((thing) => thing.name)), now);
    if (started.count !== 1) return 'skipped';
  }

  const progress = request.paused as unknown as Progress;
  if (!progress.person) {
    const found = await personOf(userId);
    if (!found) return 'skipped';
    progress.person = found;
    await prisma.accountDeletion.update({ where: { userId }, data: { paused: progress as unknown as Prisma.InputJsonValue } });
  }
  const person = progress.person;
  if (progress.cutoff === undefined) {
    progress.cutoff = now.getTime();
    await prisma.accountDeletion.update({ where: { userId }, data: { paused: progress as unknown as Prisma.InputJsonValue } });
  }
  const { cutoff } = progress as Cutoff;
  // Written outside the database before anything goes: a backup restored from any moment from here on still finds it
  await accountStore().noteErased(accountCode(userId), request.messages, cutoff);
  if (!progress.queued) await queueOutside(userId, progress as Cutoff, request.messages, now);

  const waiting: string[] = [];
  await stopComputers(userId, now);
  // Before their own Bricks and universes go, as well as below: the database takes a bot's file rows with the bot, and with
  // them the only word on which stored files are theirs (a file a Brick made for them, above all)
  await eraseSentFiles(person, request.messages);
  await eraseBricks(userId, now, waiting);
  await eraseUniverses(userId);
  await eraseChatsAndMemory(person);
  await eraseSharedNames(person, request.messages);
  await eraseSentFiles(person, request.messages);
  await eraseArtifacts(userId, now);
  await eraseResults(userId);
  await anonymiseJobs(person, now, waiting);
  if (waiting.length > 0) {
    await prisma.accountDeletion.updateMany({ where: { userId }, data: { lastError: `waiting: ${[...new Set(waiting)].join(', ')}`, nextTryAt: new Date(now.getTime() + HOLD_MS) } });
    return 'waiting';
  }
  await keepBans(person);
  await eraseRows(person);

  await prisma.$transaction(async (tx) => {
    const code = accountCode(userId);
    await tx.erasedAccount.upsert({ where: { code }, create: { code, messages: request.messages, erasedAt: new Date(cutoff) }, update: {} });
    await tx.user.delete({ where: { id: userId } });
    // After the row is gone, so after the database has written down the gallery name they held
    await tx.discoverHandleReservation.updateMany({ where: { userId }, data: { userId: person.token } });
    await tx.discoverCollection.updateMany({ where: { ownerId: userId }, data: { ownerId: person.token } });
  }, { timeout: 120_000 });
  await retireFiles({ files: artifactFiles, now });
  await retireLibraryFiles();
  return 'erased';
}

interface Hold {
  /** What an administrator reads in the list of waiting deletions. */
  reason: string;
  /** What the person is told, once a month. */
  body: string;
  key: string;
  report: string;
}

const sharedHold = (names: string[]): Hold => ({
  reason: `shared: ${names.length}`,
  body: `Other people use ${names.join(', ')}. Keep your account, hand these on or delete them, then ask again.`,
  key: 'account-held',
  report: 'An account deletion is held because other people use something of it',
});

const ADMINISTRATOR: Hold = {
  reason: 'administrator: its email is on the administrator list',
  body: ADMINISTRATOR_STAYS,
  key: 'account-held-administrator',
  report: 'An account deletion is held because its email is on the administrator list',
};

/** Nothing is erased: the day moves on until what is in the way is gone, and they can still keep the account. */
async function hold(userId: string, why: Hold, now: Date): Promise<Erased> {
  await prisma.accountDeletion.updateMany({ where: { userId, status: 'waiting' }, data: { dueAt: new Date(now.getTime() + DAY_MS), lastError: why.reason, nextTryAt: null } });
  await addNotice({
    userId,
    kind: 'account_held',
    dedupeKey: `${why.key}:${now.toISOString().slice(0, 7)}`,
    title: 'Your account is not deleted yet',
    body: why.body,
    href: '/admin/you',
  });
  Sentry.captureMessage(why.report, { level: 'warning', tags: { area: 'account', step: 'hold' } });
  return 'held';
}

/** What has to be taken back at other companies is written down before the rows that say what it is are deleted. */
async function queueOutside(userId: string, progress: Cutoff, messages: string, now: Date): Promise<void> {
  const universes = (await prisma.universe.findMany({ where: { ownerId: userId }, select: { id: true } })).map((row) => row.id);
  const [connections, servers] = await Promise.all([
    prisma.appConnection.findMany({ where: { OR: [{ ownerId: userId }, { universeId: { in: universes } }] }, select: { source: true, authType: true, authConfig: true, providerAccountId: true } }),
    // A sign-in saved on the Brick itself (the old custom-App form), not through a connection
    prisma.botMcpServer.findMany({ where: { connectionId: null, bot: { ownerId: userId } }, select: { authType: true, authConfig: true } }),
  ]);
  const tasks: Cleanup[] = [];
  for (const row of [...connections, ...servers.map((server) => ({ ...server, source: 'link', providerAccountId: null }))]) {
    if (row.providerAccountId) tasks.push({ kind: 'app-account', payload: { providerAccountId: row.providerAccountId } });
    if (!row.authConfig) continue;
    if (row.source === 'github') tasks.push({ kind: 'github-signin', payload: { authConfig: row.authConfig } });
    else if (row.authType === 'oauth') tasks.push({ kind: 'app-signin', payload: { authType: row.authType, authConfig: row.authConfig } });
  }
  // The game named people by their sign-in email until November 2026, so those are asked about too. Never one another account answers to
  const person = progress.person as Person;
  const emails = [person.uuid, ...(person.email ? [person.email, person.email.toLowerCase()] : [])].filter((ref) => person.refs.includes(ref));
  tasks.push({ kind: 'posthog', payload: { distinctIds: [...new Set([userId, personHash(userId), ...emails])] } });
  // The chat account. After a restore the address is left out: a chat account they have made since is found by it
  tasks.push({
    kind: 'chat-account',
    payload: { action: messages === 'erase' ? 'erase' : 'keep', subject: person.uuid, email: progress.reapply ? null : person.email, chatId: person.matrixChatId, createdBefore: progress.cutoff },
  });
  progress.queued = true;
  await prisma.$transaction(async (tx) => {
    // A lock still waiting is overtaken
    await tx.accountCleanup.deleteMany({ where: { code: accountCode(userId), kind: 'chat-account' } });
    await queueCleanups(tx, accountCode(userId), tasks, now);
    await tx.accountDeletion.update({ where: { userId }, data: { paused: progress as unknown as Prisma.InputJsonValue } });
  });
}

async function stopComputers(userId: string, now: Date): Promise<void> {
  const [bricks, elsewhere] = await Promise.all([
    prisma.bot.findMany({ where: { ownerId: userId, computer: { isNot: null } }, select: { id: true } }),
    prisma.computerJob.findMany({ where: { personId: userId, status: { in: ACTIVE_JOBS } }, select: { botId: true }, distinct: ['botId'] }),
  ]);
  for (const { id } of bricks) await stopComputerWork(id, 'off', now);
  for (const { botId } of elsewhere) await stopJobFor(botId, userId, now);
}

/** Their own Bricks are deleted as a Brick is, with no days of Undo left. (A room's bot has no owner: it goes with its room.) */
async function eraseBricks(userId: string, now: Date, waiting: string[]): Promise<void> {
  const bricks = await prisma.bot.findMany({ where: { ownerId: userId, roomId: null }, select: { id: true, deletedAt: true } });
  for (const brick of bricks) {
    if (!brick.deletedAt) await deleteBrick(brick.id, userId, now);
    await prisma.bot.updateMany({ where: { id: brick.id, ownerId: userId, deletedAt: { not: null } }, data: { goneAt: now } });
    const purged = await purgeBrick(brick.id, now);
    // What its computer ran is not in the books yet: money first, looked at again shortly
    if (purged !== 'purged') waiting.push('a Brick’s computer');
  }
  // The machines and saved copies of what was just purged; what fails is retried by the purge sweep, which already exists
  await sweepPurges(now, bricks.map((brick) => brick.id));
}

/** Universes only they use (one with other members was handed on or deleted before the request was taken). */
async function eraseUniverses(userId: string): Promise<void> {
  const universes = await prisma.universe.findMany({ where: { ownerId: userId }, select: { id: true, ownershipOffer: { select: { id: true, toUserId: true } } } });
  for (const universe of universes) {
    await deleteWithBotData({ universeId: universe.id }, (tx) => tx.universe.delete({ where: { id: universe.id, ownerId: userId } }));
    if (universe.ownershipOffer) await clearOffered(universe.ownershipOffer.toUserId, universe.ownershipOffer.id);
  }
}

/**
 * What Bricks saved of them: transcripts and memory. A bot server that holds it could save it back, so each gets a Forget
 * mark first (the same marks a person's own Forget leaves; the bot server removes them once it has dropped the person).
 * Brick by Brick, under the locks every Forget of that Brick takes, so no save or Forget of it crosses this.
 */
async function eraseChatsAndMemory(person: Person): Promise<void> {
  const mine = { OR: [{ userId: person.userId }, { userUuid: { in: person.refs }, userId: null }] };
  // A bot server may hold them under any of their ids with no row here that says so (the only one left can be history), and
  // would save them back: each id gets a Forget. A Forget stays until that bot server reports it, which for a Brick that is off
  // can be never, so it is written under the saved id alone: no address, and not the chat id or Orbit id, which no bot server
  // names people by. No bot server holds a row set aside.
  const namesNobody = (ref: string) => ref === person.userId || ref.startsWith('@');
  const names = [...new Set(person.refs.filter((ref) => !isSetAsideId(ref) && !namesNobody(ref)).map(storedPlayerId))];
  // Marks left before (their own "Forget everything", a manager's Forget) can hold the address itself: on every Brick they are
  // written over with the saved id, and those under the chat id or Orbit id go
  const raw = person.refs.filter((ref) => namesNobody(ref) || storedPlayerId(ref) !== ref);
  const [talks, memories, marked, noted] = await Promise.all([
    prisma.botsConversation.findMany({ where: mine, select: { botId: true }, distinct: ['botId'] }),
    prisma.botsMemory.findMany({ where: mine, select: { botId: true }, distinct: ['botId'] }),
    prisma.botMemoryForget.findMany({ where: { userUuid: { in: raw } }, select: { botId: true }, distinct: ['botId'] }),
    prisma.botMemoryForgetDone.findMany({ where: { userUuid: { in: raw } }, select: { botId: true }, distinct: ['botId'] }),
  ]);
  const spoke = new Set([...talks, ...memories].map((row) => row.botId));
  for (const botId of new Set([...spoke, ...marked.map((row) => row.botId), ...noted.map((row) => row.botId)])) {
    await prisma.$transaction(async (tx) => {
      await lockRowMoves(tx, botId);
      await lockForgetNumbers(tx, botId);
      await lockPeople(tx, botId, [...person.refs, ...names]);
      // A Brick that is gone gets no mark: no save for it is taken
      const stands = await botStands(tx, botId);
      const before = await tx.botMemoryForget.findMany({ where: { botId, userUuid: { in: raw } }, select: { userUuid: true } });
      const marks = new Set<string>();
      if (spoke.has(botId)) {
        // Not where the Brick keeps another account's memory under it (one that had the address after them): its bot server would drop that one
        const others = await tx.botsMemory.findMany({
          where: { botId, userUuid: { in: names }, AND: [{ userId: { not: null } }, { userId: { not: person.userId } }] },
          select: { userUuid: true },
        });
        const held = new Set(others.map((row) => row.userUuid));
        for (const name of names) if (!held.has(name)) marks.add(name);
      }
      for (const { userUuid } of before) if (userUuid && !namesNobody(userUuid)) marks.add(storedPlayerId(userUuid));
      await tx.botMemoryForget.deleteMany({ where: { botId, userUuid: { in: raw } } });
      // The database notes each mark that goes, and a chat id holds the address: those notes go too. The saved ids get the
      // marks below, which hold a late save back themselves
      await tx.botMemoryForgetDone.deleteMany({ where: { botId, userUuid: { in: raw } } });
      if (stands && marks.size > 0) await tx.botMemoryForget.createMany({ data: addressesLast(marks).map((userUuid) => ({ botId, userUuid })) });
      await tx.botsConversation.deleteMany({ where: { botId, ...mine } });
      await tx.botsMemory.deleteMany({ where: { botId, ...mine } });
    }, { timeout: 70_000, maxWait: 10_000 });
  }
}

/** Other people's own lists of what was shared in chats name the sender. Erase: those entries go. Keep: the name goes. */
async function eraseSharedNames(person: Person, messages: string): Promise<void> {
  const chat = person.matrixChatId;
  if (!chat) return;
  const sent = { senderChatId: chat, userId: { not: person.userId } };
  if (messages === 'erase') await prisma.nearbySharedItem.deleteMany({ where: sent });
  else await prisma.nearbySharedItem.updateMany({ where: sent, data: { senderChatId: null, senderName: GONE } });
  await prisma.$executeRaw`UPDATE "nearby_shared_items" SET "with_chat_ids" = array_remove("with_chat_ids", ${chat}) WHERE ${chat} = ANY("with_chat_ids")`;
}

/**
 * Files they sent Bricks, and files Bricks made for them: the rows go, and a stored file that goes too is listed for the bot
 * server to remove (deleteErasedFileRows says which). Only one known to be theirs (sent by them in a direct chat, or marked
 * proven). "Erase" takes what they sent; "Keep" leaves what others saw.
 */
async function eraseSentFiles(person: Person, messages: string): Promise<void> {
  const refs = Prisma.join(person.refs);
  // What they had already deleted goes for good now, whatever they chose about their messages
  await emptyTrash(person.userId);
  const theirs: Prisma.BotFileWhereInput = { OR: [{ ownerId: person.userId }, { ownerId: null, personRef: { in: person.refs } }] };
  await inStoredDeletes(async (tx) => {
    await deleteErasedFileRows(tx, theirs, messages === 'erase');
    // Who was in the chat of someone else's file, also one that waits in somebody's deleted files
    await tx.$executeRaw`UPDATE "drive_trash" SET "row" = jsonb_set("row", '{seenBy}', ("row"->'seenBy') - ARRAY[${refs}]::text[]) WHERE jsonb_exists_any("row"->'seenBy', ARRAY[${refs}]::text[])`;
    await tx.$executeRaw`UPDATE "bot_files" SET "seen_by" = ARRAY(SELECT x FROM unnest("seen_by") AS x WHERE x NOT IN (${refs})) WHERE "seen_by" && ARRAY[${refs}]::text[]`;
  }, { maxWait: 10_000 });
}

/** Their artifacts, with their links, Discover listings and files. A copy somebody else made of one is theirs and stays. */
async function eraseArtifacts(userId: string, now: Date): Promise<void> {
  const artifacts = await prisma.artifact.findMany({ where: { ownerId: userId }, select: { id: true } });
  for (const { id } of artifacts) {
    await prisma.$transaction(async (tx) => {
      const versions = await tx.artifactVersion.findMany({ where: { artifactId: id }, select: { fileKey: true, media: true } });
      const keys = versions.flatMap((version) => [version.fileKey, ...((version.media as unknown as { key: string }[] | null) ?? []).map((file) => file.key)]);
      await retireDiscoverOf(tx, { kind: 'artifact', id }, now);
      // Listed with the delete, so a file the bucket will not remove now is still removed later
      await tx.artifactRetiredFile.createMany({ data: keys.map((key) => ({ key })), skipDuplicates: true });
      await tx.artifact.deleteMany({ where: { id } });
    });
  }
  if ((await eraseFactsOfPerson(userId)) === null) throw new Error('The record of artifact openings could not be reached');
}

/** Files their jobs made for them, and their data file. */
async function eraseResults(userId: string): Promise<void> {
  const results = await prisma.ownedResult.findMany({ where: { ownerId: userId }, select: { id: true, storageKey: true } });
  await prisma.$transaction([
    prisma.computerJobFile.deleteMany({ where: { ownerId: userId } }),
    prisma.artifactRetiredFile.createMany({ data: results.map((row) => ({ key: row.storageKey })), skipDuplicates: true }),
    prisma.ownedResult.deleteMany({ where: { id: { in: results.map((row) => row.id) } } }),
  ]);
  const file = await prisma.accountFile.findUnique({ where: { userId } });
  if (file?.storageKey) await accountStore().remove(file.storageKey);
  await prisma.accountFile.deleteMany({ where: { userId } });
}

/** Jobs they started on Bricks that stay: the cost stays in the books, what they asked and saw goes. */
async function anonymiseJobs(person: Person, now: Date, waiting: string[]): Promise<void> {
  // Also one that ended a moment ago and is still being closed: its time goes into the books under the person first
  const busy = { OR: [{ status: { in: ACTIVE_JOBS } }, { endClosedAt: null, endedAt: { gt: new Date(now.getTime() - HOLD_MS) } }] };
  if (await prisma.computerJob.count({ where: { personId: person.userId, ...busy } })) {
    waiting.push('a computer job that is still stopping');
    return;
  }
  const jobs = (await prisma.computerJob.findMany({ where: { personId: person.userId }, select: { id: true } })).map((job) => job.id);
  const jobId = { jobId: { in: jobs } };
  await prisma.$transaction([
    prisma.computerJobStep.deleteMany({ where: jobId }),
    prisma.computerJobNote.deleteMany({ where: jobId }),
    prisma.computerJobVisit.deleteMany({ where: jobId }),
    prisma.computerJobInput.deleteMany({ where: jobId }),
    prisma.computerJob.updateMany({ where: { id: { in: jobs }, endToldAt: null }, data: { endToldAt: now, handoverUntold: false } }),
    prisma.computerJob.updateMany({
      where: { id: { in: jobs } },
      data: {
        personId: person.token, title: 'A task', brief: null, stepLabel: null, readyWhat: null, readyWhere: null, restartWhat: null, restartWhere: null,
        endNote: null, originKind: null, originRef: null, startKey: null, startFiles: Prisma.DbNull, endFiles: Prisma.DbNull,
      },
    }),
  ]);
}

async function keepBans(person: Person): Promise<void> {
  await prisma.ban.updateMany({ where: { userId: person.userId }, data: { userId: null, signInCode: signInCode(person.uuid), appealText: null } });
}

/** Every table lib/account/registry.ts says to delete or to cut the person out of. */
async function eraseRows(person: Person): Promise<void> {
  for (const [model, entry] of Object.entries(ACCOUNT_DATA)) {
    for (const part of entry.parts ?? []) {
      if (part.erase === 'delete') await delegate(model).deleteMany({ where: part.mine(person) });
      else if (typeof part.erase === 'function') await delegate(model).updateMany({ where: part.mine(person), data: part.erase(person) });
    }
  }
}
