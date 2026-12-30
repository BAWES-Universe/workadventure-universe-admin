/**
 * What goes when a bot is deleted (#512) and when a super admin cleans up old memory (#511), against a real database: the
 * rows have no foreign key to the bot, and a save from the bot server can be running while they are removed. Runs only with
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database (the clean-up here removes ALL bot memory in it):
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/bot-data-delete-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import type { Prisma } from '@prisma/client';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));

import { getSessionUser } from '@/lib/auth-session';
import { prisma } from '@/lib/db';
import { deleteWithBotData, FORGET_BATCH, forgetNotice, forgetsNotHeard, takeForgets, acknowledgeForgets } from '@/lib/bot-privacy';
import { checkStore } from '@/lib/bot-files';
import { createBrick } from '@/lib/brick-create';
import { deleteBrick } from '@/lib/brick-delete';
import { purgeBrick } from '@/lib/brick-purge';
import { confirmFileRemovals, deleteSentFile, pendingFileRemovals, LISTS_HOLD_DAYS } from '@/lib/brick-files';
import { emptyTrash } from '@/lib/drive-trash';
import { forgetItemKey, forgetMyEverything, lockForgetNumbers, lockPeople, rememberingOf, saveMemoryRow } from '@/lib/bot-memory-person';
import { POST as saveMemory } from '@/app/api/bots/memory/[id]/route';
import { POST as saveConversation } from '@/app/api/bots/[id]/conversations/route';
import { POST as saveMetrics } from '@/app/api/bots/metrics/route';
import { POST as saveTestResult } from '@/app/api/bots/test/results/route';
import { POST as reportDropped } from '@/app/api/bots/memory/[id]/forgotten/route';
import { POST as managerForget } from '@/app/api/bots/[id]/forget/route';
import { DELETE as cleanUp } from '@/app/api/bots/memory/cleanup/route';
import { GET as preview } from '@/app/api/bots/memory/cleanup/preview/route';
import { DELETE as deleteBotRoute } from '@/app/api/bots/[id]/route';
import { DELETE as deleteConfigurationRoute } from '@/app/api/bots/configuration/[id]/route';
import { DELETE as deleteRoomRoute } from '@/app/api/admin/rooms/[id]/route';
import { DELETE as deleteWorldRoute } from '@/app/api/admin/worlds/[id]/route';
import { DELETE as deleteUniverseRoute } from '@/app/api/admin/universes/[id]/route';

// Nobody is signed in unless a test says who
jest.mock('@/lib/auth-session', () => ({ ...jest.requireActual('@/lib/auth-session'), getSessionUser: jest.fn(async () => null) }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

process.env.UPLOADER_URL = 'https://play.example/uploader';

const SERVICE_TOKEN = 'service-secret';
const ADMIN_TOKEN = 'admin-secret';
const tag = randomUUID().slice(0, 8);
const DAY = 24 * 60 * 60 * 1000;
const ITEM_KEY = 'a'.repeat(32);
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

let ownerId = '';
let universeId = '';
let worldId = '';
let roomId = '';
const bots: string[] = [];
let fileNumber = 0;

function request(token: string, path: string, method: string, body?: unknown) {
  return new NextRequest(`http://localhost${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

async function newBot(): Promise<string> {
  const bot = await prisma.bot.create({ data: { roomId, name: 'Guide', createdById: ownerId } });
  bots.push(bot.id);
  return bot.id;
}

async function remember(botId: string, userUuid: string, updatedAt = new Date(), createdAt = updatedAt) {
  await prisma.botsMemory.create({ data: { botId, userUuid, memories: { personalInfo: { name: userUuid } }, createdAt, updatedAt } });
}

async function everythingFor(botId: string) {
  await remember(botId, 'ann');
  await prisma.botsConversation.create({ data: { botId, userUuid: 'ann', messages: [], startedAt: new Date(), endedAt: new Date(), messageCount: 0 } });
  await prisma.botMemoryForget.create({ data: { botId, userUuid: 'bo' } });
  await prisma.botMemoryItemForget.create({ data: { botId, userUuid: 'ann', itemKey: ITEM_KEY, kind: 'fact' } });
  await prisma.botsMetric.create({ data: { botId, metricType: 'response_time', metricValue: 1 } });
  await prisma.botsTestResult.create({ data: { testId: randomUUID(), botId, results: {}, passed: true } });
}

const notesOf = (botId: string) => prisma.botMemoryForgetDone.count({ where: { botId } });

async function rowsOf(botId: string): Promise<number[]> {
  const where = { botId };
  return Promise.all([prisma.botsMemory.count({ where }), prisma.botsConversation.count({ where }), prisma.botMemoryForget.count({ where }), prisma.botMemoryItemForget.count({ where }), prisma.botsMetric.count({ where }), prisma.botsTestResult.count({ where })]);
}

const NOTHING = [0, 0, 0, 0, 0, 0];

async function file(botId: string, fileId: string, source = 'person', chatKind = 'dm') {
  await prisma.botFile.create({ data: { botId, number: ++fileNumber, source, kind: 'document', name: 'notes.txt', chatKind, chatRef: `${chatKind}-1`, bucket: 'chat', fileId, uploadProven: true } });
}

const queuedFor = async (botIds: string[]) => (await prisma.botFileRemoval.findMany({ where: { botId: { in: botIds } } })).map((row) => row.fileId);

async function save(botId: string, userUuid: string) {
  const response = await saveMemory(request(SERVICE_TOKEN, `/api/bots/memory/${botId}`, 'POST', { memories: [{ userUuid, isGuest: true, memories: { personalInfo: { name: userUuid } } }] }), params(botId));
  expect(response.status).toBe(200);
  await settle(); // the rows are written after the answer
  return (await response.json()) as { forget?: { everyone: boolean; userUuids: string[]; rows: { id: string }[] } };
}

async function clean(query: string) {
  const response = await cleanUp(request(ADMIN_TOKEN, `/api/bots/memory/cleanup?${query}`, 'DELETE'));
  expect(response.status).toBe(200);
  return (await response.json()) as { deletedCount: number; botsAffected: number };
}

run('bot data goes for good (real database)', () => {
  beforeAll(async () => {
    process.env.BOT_SERVICE_TOKEN = SERVICE_TOKEN;
    process.env.ADMIN_API_TOKEN = ADMIN_TOKEN;
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const owner = await prisma.user.create({ data: { uuid: `del-${tag}`, email: `del-${tag}@example.test`, name: 'Owner' } });
    ownerId = owner.id;
  });

  beforeEach(async () => {
    const universe = await prisma.universe.create({ data: { slug: `del-${randomUUID().slice(0, 8)}`, name: 'Delete', ownerId, isPublic: true } });
    universeId = universe.id;
    worldId = (await prisma.world.create({ data: { universeId, slug: 'hq', name: 'HQ' } })).id;
    roomId = (await prisma.room.create({ data: { worldId, slug: 'lobby', name: 'Lobby' } })).id;
  });

  afterEach(async () => {
    const where = { botId: { in: bots } };
    await prisma.botsMemory.deleteMany({ where });
    await prisma.botsConversation.deleteMany({ where });
    await prisma.botMemoryForget.deleteMany({ where });
    await prisma.botMemoryItemForget.deleteMany({ where });
    await prisma.botsMetric.deleteMany({ where });
    await prisma.botsTestResult.deleteMany({ where });
    await prisma.universe.deleteMany({ where: { id: universeId } });
    bots.length = 0;
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: ownerId } });
    await prisma.$disconnect();
  });

  it('deletes a bot that does not hide its chats with everything kept for it, and leaves the next bot alone', async () => {
    const gone = await newBot();
    const stays = await newBot();
    await everythingFor(gone);
    await everythingFor(stays);

    await deleteWithBotData({ id: gone }, (tx) => tx.bot.deleteMany({ where: { id: gone } }));

    expect(await rowsOf(gone)).toEqual(NOTHING);
    // Nor the note the database writes as a Forget goes
    expect(await notesOf(gone)).toBe(0);
    expect(await rowsOf(stays)).toEqual([1, 1, 1, 1, 1, 1]);
  });

  it('asks for the files people sent a deleted bot to leave the uploader, unless a bot that stays opens the same file', async () => {
    const gone = await newBot();
    const stays = await newBot();
    const only = `only-${randomUUID()}`;
    const shared = `shared-${randomUUID()}`;
    await file(gone, only);
    await file(gone, shared);
    await file(gone, `made-${randomUUID()}`, 'bot');
    await file(stays, shared);

    await deleteWithBotData({ id: gone }, (tx) => tx.bot.deleteMany({ where: { id: gone } }));

    // The shared one is written down too, and waits for the bot that stays
    expect((await queuedFor([gone])).sort()).toEqual([only, shared].sort());
    expect((await pendingFileRemovals(gone)).map((one) => one.fileId)).toEqual([only]);
    await prisma.botFileRemoval.deleteMany({ where: { botId: gone } });
  });

  it('keeps a file others may still have: one from a nearby chat, or one in somebody\'s list of shared things', async () => {
    const gone = await newBot();
    const sent = `direct-${randomUUID()}`;
    const nearby = `nearby-${randomUUID()}`;
    const both = `both-${randomUUID()}`;
    const listed = `listed-${randomUUID()}`;
    await file(gone, sent);
    await file(gone, nearby, 'person', 'nearby');
    await file(gone, both);
    await file(gone, both, 'person', 'nearby');
    await file(gone, listed);
    const someone = await prisma.user.create({ data: { uuid: randomUUID() } });
    await prisma.nearbySharedItem.create({ data: { userId: someone.id, itemKey: listed, kind: 'file', name: 'notes.txt', fileId: `chat/${listed}`, senderName: 'Ann', sentAt: new Date() } });

    await deleteWithBotData({ id: gone }, (tx) => tx.bot.deleteMany({ where: { id: gone } }));

    // The listed one is asked for too, but not handed out while somebody's list names it
    expect((await queuedFor([gone])).sort()).toEqual([sent, listed].sort());
    expect((await pendingFileRemovals(gone)).map((one) => one.fileId)).toEqual([sent]);
    await prisma.botFileRemoval.deleteMany({ where: { botId: gone } });
    await prisma.user.delete({ where: { id: someone.id } });
  });

  const handedOut = async (botId: string) => (await pendingFileRemovals(botId)).map((one) => one.fileId);
  const listFor = (userId: string, itemKey: string, fileId: string) =>
    prisma.nearbySharedItem.create({ data: { userId, itemKey, kind: 'file', name: 'n', senderName: 's', sentAt: new Date(), fileId: `chat/${fileId}` } });

  it('still owes the removal of a file somebody listed, and hands it out once the entry is gone', async () => {
    const gone = await newBot();
    const only = `held-${randomUUID()}`;
    await file(gone, only);
    await listFor(ownerId, only, only);

    await deleteWithBotData({ id: gone }, (tx) => tx.bot.deleteMany({ where: { id: gone } }));
    expect(await handedOut(gone)).toEqual([]);

    await prisma.nearbySharedItem.deleteMany({ where: { itemKey: only } });
    expect(await handedOut(gone)).toEqual([only]);
    await prisma.botFileRemoval.deleteMany({ where: { botId: gone } });
  });

  it('does not hand out a file that a list names only after the bot was deleted', async () => {
    const gone = await newBot();
    const late = `late-${randomUUID()}`;
    await file(gone, late);
    await deleteWithBotData({ id: gone }, (tx) => tx.bot.deleteMany({ where: { id: gone } }));

    await listFor(ownerId, late, late);

    expect(await handedOut(gone)).toEqual([]);
    await prisma.nearbySharedItem.deleteMany({ where: { itemKey: late } });
    await prisma.botFileRemoval.deleteMany({ where: { botId: gone } });
  });

  it('holds it for a month at most, however long an entry stays', async () => {
    const gone = await newBot();
    const kept = `month-${randomUUID()}`;
    await file(gone, kept);
    await listFor(ownerId, kept, kept);
    await deleteWithBotData({ id: gone }, (tx) => tx.bot.deleteMany({ where: { id: gone } }));

    const row = await prisma.botFileRemoval.findFirstOrThrow({ where: { fileId: kept } });
    expect(Math.round((row.listsHoldUntil!.getTime() - Date.now()) / DAY)).toBe(LISTS_HOLD_DAYS);
    await prisma.botFileRemoval.update({ where: { id: row.id }, data: { listsHoldUntil: new Date(Date.now() - 60_000) } });

    expect(await handedOut(gone)).toEqual([kept]);
    await prisma.nearbySharedItem.deleteMany({ where: { itemKey: kept } });
    await prisma.botFileRemoval.deleteMany({ where: { botId: gone } });
  });

  const rowFor = (botId: string, person: string | null, data: Record<string, unknown>) =>
    prisma.botFile.create({ data: { botId, ownerId: person, number: ++fileNumber, source: 'person', kind: 'document', name: 'n.pdf', chatKind: 'nearby', chatRef: 'bubble', uploadProven: true, ...data } });
  const someoneElse = async () => (await prisma.user.create({ data: { uuid: `other-${randomUUID()}` } })).id;
  const brickOf = async (person: string) => (await createBrick({ ownerId: person, name: 'Listens' })).id;
  const dropBrick = async (botId: string, person: string) => {
    await deleteBrick(botId, person, new Date(Date.now() - 30 * DAY));
    expect(await purgeBrick(botId)).toBe('purged');
  };
  const clearFile = async (id: string) => {
    await prisma.botFile.deleteMany({ where: { OR: [{ fileId: id }, { url: { contains: id } }] } });
    await prisma.botFileRemoval.deleteMany({ where: { fileId: id } });
  };


  // As the release before: one file's delete never takes the copy from under a row that opens it
  it('keeps a copy somebody passed on while the other still has it, whoever deletes', async () => {
    const other = await someoneElse();
    const mine = await brickOf(ownerId);
    const theirs = await brickOf(other);
    const wanted = `${randomUUID()}.pdf`;
    const own = await rowFor(mine, ownerId, { bucket: 'chat', fileId: wanted });
    const passedOn = await rowFor(theirs, other, { bucket: 'chat', fileId: wanted });

    expect(await deleteSentFile(theirs, other, passedOn.id)).toBe(true);
    expect(await handedOut(theirs)).toEqual([]);
    expect(await deleteSentFile(mine, ownerId, own.id)).toBe(true);
    // Each delete waits in Deleted files: the copy stays while either of the two can still put it back
    await emptyTrash(ownerId);
    expect([...(await handedOut(theirs)), ...(await handedOut(mine))]).toEqual([]);
    await emptyTrash(other);
    expect([...(await handedOut(theirs)), ...(await handedOut(mine))]).toEqual([wanted]);
    await clearFile(wanted);
  });

  it('waits, for a deleted room bot, while someone else\'s row still names the file', async () => {
    const other = await someoneElse();
    const theirs = await brickOf(other);
    const gone = await newBot();
    const wanted = `${randomUUID()}.pdf`;
    await rowFor(theirs, other, { bucket: 'chat', fileId: wanted, chatKind: 'dm', chatRef: 'dm-2' });
    await rowFor(gone, ownerId, { bucket: 'chat', fileId: wanted, chatKind: 'dm', chatRef: 'dm-1' });

    await deleteWithBotData({ id: gone }, (tx) => tx.bot.deleteMany({ where: { id: gone } }));

    expect(await handedOut(gone)).toEqual([]);
    await prisma.botFile.deleteMany({ where: { botId: theirs } });
    expect(await handedOut(gone)).toEqual([wanted]);
    await clearFile(wanted);
  });

  it('waits while the same person still lists the file in another Brick, and goes with the last', async () => {
    const one = await brickOf(ownerId);
    const two = await brickOf(ownerId);
    const wanted = `${randomUUID()}.pdf`;
    const first = await rowFor(one, ownerId, { bucket: 'chat', fileId: wanted });
    const second = await rowFor(two, ownerId, { bucket: 'chat', fileId: wanted });

    expect(await deleteSentFile(one, ownerId, first.id)).toBe(true);
    expect(await handedOut(one)).toEqual([]);
    expect(await deleteSentFile(two, ownerId, second.id)).toBe(true);
    await emptyTrash(ownerId);
    // Listed under whichever of the two was cleared first
    expect([...(await handedOut(one)), ...(await handedOut(two))]).toEqual([wanted]);
    await clearFile(wanted);
  });

  // Both Bricks list it under whoever sent it
  it('keeps a file two Bricks heard from someone while either still lists it', async () => {
    const [sender, other] = [await someoneElse(), await someoneElse()];
    const mine = await brickOf(ownerId);
    const theirs = await brickOf(other);
    const heard = `${randomUUID()}.pdf`;
    await rowFor(mine, sender, { bucket: 'chat', fileId: heard });
    await rowFor(theirs, sender, { bucket: 'chat', fileId: heard });

    await dropBrick(mine, ownerId);
    expect(await handedOut(mine)).toEqual([]);
    await dropBrick(theirs, other);
    // One removal for one sender, listed under the Brick that asked first
    expect([...(await handedOut(mine)), ...(await handedOut(theirs))]).toEqual([heard]);
    await clearFile(heard);
  });

  // Links are stored read as addresses, and so is the setting: how either was typed makes no difference
  it('knows a link to the uploader however the host and port were written', async () => {
    const mine = await brickOf(ownerId);
    const id = `${randomUUID()}.pdf`;
    const own = await rowFor(mine, ownerId, checkStore({ url: `HTTPS://Play.Example:443/uploader/upload-file/${id}` }) as { url: string });
    const before = process.env.UPLOADER_URL;
    process.env.UPLOADER_URL = 'https://PLAY.example:443/uploader/';
    try {
      expect(await deleteSentFile(mine, ownerId, own.id)).toBe(true);
      await emptyTrash(ownerId);
      expect(await handedOut(mine)).toEqual([id]);
    } finally {
      process.env.UPLOADER_URL = before;
      await clearFile(id);
    }
  });

  it('hands out what the release before listed as that release would, whatever names it', async () => {
    const other = await newBot();
    const wanted = `earlier-${randomUUID()}`;
    await file(other, wanted);
    const old = await prisma.botFileRemovalEarlier.create({ data: { botId: other, bucket: 'chat', fileId: wanted } });

    expect(await handedOut(other)).toEqual([wanted]);
    await prisma.botFileRemovalEarlier.deleteMany({ where: { id: old.id } });
  });

  it('keeps a copy kept only as a link while another row names it', async () => {
    const other = await someoneElse();
    const mine = await brickOf(ownerId);
    const theirs = await brickOf(other);
    const id = `${randomUUID()}.pdf`;
    const url = `https://play.example/uploader/upload-file/${id}`;
    await rowFor(mine, ownerId, { url });
    const passedOn = await rowFor(theirs, other, { url });

    expect(await deleteSentFile(theirs, other, passedOn.id)).toBe(true);
    await emptyTrash(other);
    expect(await handedOut(theirs)).toEqual([]);
    await prisma.botFile.deleteMany({ where: { botId: mine } });
    expect(await handedOut(theirs)).toEqual([id]);
    await clearFile(id);
  });

  it.each(['the file', 'the Brick'])('asks for a file kept only as a link when a person deletes %s', async (what) => {
    const brick = (await createBrick({ ownerId, name: 'Links' })).id;
    const id = `${randomUUID()}.pdf`;
    const row = { botId: brick, ownerId, source: 'person', kind: 'document', name: 'n.pdf', chatKind: 'dm', chatRef: 'dm-1' };
    const linked = await prisma.botFile.create({ data: { ...row, number: ++fileNumber, url: `https://play.example/uploader/upload-file/${id}` } });
    // A link that is no upload of ours asks for nothing
    const outside = await prisma.botFile.create({ data: { ...row, number: ++fileNumber, url: 'https://example.com/report.pdf' } });

    if (what === 'the file') {
      expect(await deleteSentFile(brick, ownerId, linked.id)).toBe(true);
      expect(await deleteSentFile(brick, ownerId, outside.id)).toBe(true);
      await emptyTrash(ownerId);
    } else {
      await deleteBrick(brick, ownerId, new Date(Date.now() - 30 * DAY));
      expect(await purgeBrick(brick)).toBe('purged');
    }

    expect((await prisma.botFileRemoval.findMany({ where: { botId: brick } })).map((one) => [one.bucket, one.fileId])).toEqual([['link', id]]);
    expect(await handedOut(brick)).toEqual([id]);
    await prisma.botFileRemoval.deleteMany({ where: { botId: brick } });
    await prisma.brickPurge.deleteMany({ where: { botId: brick } });
  });

  // The release before this one hands out every row of the table it knows: during a roll-out or after going back
  it('puts nothing where the release before would hand it out, and still finishes what that release listed', async () => {
    const roomBot = await newBot();
    const other = await newBot();
    const [listed, shared, before] = ['listed', 'shared', 'before'].map((name) => `${name}-${randomUUID()}`);
    await file(roomBot, listed);
    await file(roomBot, shared);
    const brick = (await createBrick({ ownerId, name: 'Own' })).id;
    for (const botId of [brick, other]) await prisma.botFile.create({ data: { botId, ownerId, number: ++fileNumber, source: 'person', kind: 'document', name: 'notes.txt', chatKind: 'dm', chatRef: 'dm-1', bucket: 'chat', fileId: botId === brick ? shared : before } });
    await listFor(ownerId, listed, listed);
    await deleteWithBotData({ id: roomBot }, (tx) => tx.bot.deleteMany({ where: { id: roomBot } }));
    // A person's own delete of an upload another row still names waits too
    await file(other, shared);
    const own = await prisma.botFile.findFirstOrThrow({ where: { botId: brick } });
    expect(await deleteSentFile(brick, ownerId, own.id)).toBe(true);

    expect(await prisma.botFileRemovalEarlier.findMany({ where: { fileId: { in: [listed, shared] } } })).toEqual([]);

    const old = await prisma.botFileRemovalEarlier.create({ data: { botId: other, bucket: 'chat', fileId: `old-${before}` } });
    expect((await pendingFileRemovals(other)).map((one) => one.id)).toEqual([old.id]);
    expect(await confirmFileRemovals([old.id])).toBe(1);
    expect(await prisma.botFileRemovalEarlier.count({ where: { id: old.id } })).toBe(0);
    await prisma.nearbySharedItem.deleteMany({ where: { itemKey: listed } });
    await prisma.botFile.deleteMany({ where: { botId: brick } });
    await prisma.botFileRemoval.deleteMany({ where: { fileId: { in: [listed, shared] } } });
  });

  it('lists more files of a deleted bot at once than one statement can name', async () => {
    const roomBot = await newBot();
    await prisma.botFile.createMany({ data: Array.from({ length: 18_000 }, (_, index) => ({ botId: roomBot, number: index + 1, source: 'person', kind: 'document', name: 'notes.txt', chatKind: 'dm', chatRef: 'dm-1', bucket: 'chat', fileId: `many-${tag}-${index}` })) });

    await deleteWithBotData({ id: roomBot }, (tx) => tx.bot.deleteMany({ where: { id: roomBot } }));

    expect(await prisma.botFileRemoval.count({ where: { botId: roomBot } })).toBe(18_000);
    await prisma.botFileRemoval.deleteMany({ where: { botId: roomBot } });
    // Eighteen thousand rows are put in and taken out: more than the usual ten seconds on a shared runner
  }, 60_000);

  // What a person deletes leaves storage also when somebody lists it: their own delete is not held by a list
  it.each(['the file', 'the Brick'])('hands it out all the same once a person deletes %s that also named it', async (what) => {
    const roomBot = await newBot();
    const brick = (await createBrick({ ownerId, name: 'Own' })).id;
    const shared = `own-${randomUUID()}`;
    for (const botId of [roomBot, brick])
      await prisma.botFile.create({ data: { botId, ownerId, number: ++fileNumber, source: 'person', kind: 'document', name: 'notes.txt', chatKind: 'dm', chatRef: 'dm-1', bucket: 'chat', fileId: shared } });
    await listFor(ownerId, shared, shared);
    await deleteWithBotData({ id: roomBot }, (tx) => tx.bot.deleteMany({ where: { id: roomBot } }));

    if (what === 'the file') {
      const row = await prisma.botFile.findFirstOrThrow({ where: { botId: brick } });
      expect(await deleteSentFile(brick, ownerId, row.id)).toBe(true);
      await emptyTrash(ownerId);
    } else {
      await deleteBrick(brick, ownerId, new Date(Date.now() - 30 * DAY));
      expect(await purgeBrick(brick)).toBe('purged');
    }

    expect((await prisma.botFileRemoval.findMany({ where: { fileId: shared } })).map((row) => row.waitsForLists)).toEqual([false]);
    await prisma.nearbySharedItem.deleteMany({ where: { itemKey: shared } });
    await prisma.botFileRemoval.deleteMany({ where: { fileId: shared } });
  });

  it.each(['the Brick', 'the room bot'])('takes a nearby file a Brick and a room bot share once both are gone, %s going first', async (first) => {
    const roomBot = await newBot();
    const brick = (await createBrick({ ownerId, name: 'Shared' })).id;
    const shared = `both-kinds-${randomUUID()}`;
    await file(roomBot, shared, 'person', 'nearby');
    await file(brick, shared, 'person', 'nearby');
    const handedOut = async () => (await pendingFileRemovals()).filter((removal) => removal.fileId === shared).length;
    const dropBrick = async () => {
      await deleteBrick(brick, ownerId, new Date(Date.now() - 30 * DAY));
      expect(await purgeBrick(brick)).toBe('purged');
    };
    const dropRoomBot = () => deleteWithBotData({ id: roomBot }, (tx) => tx.bot.deleteMany({ where: { id: roomBot } }));

    await (first === 'the Brick' ? dropBrick() : dropRoomBot());
    expect(await handedOut()).toBe(0);
    await (first === 'the Brick' ? dropRoomBot() : dropBrick());
    expect(await handedOut()).toBe(1);

    await prisma.botFileRemoval.deleteMany({ where: { fileId: shared } });
    await prisma.brickPurge.deleteMany({ where: { botId: brick } });
  });

  it('asks for a file two bots share to leave when both are deleted at the same moment', async () => {
    const one = await newBot();
    const two = await newBot();
    const shared = `pair-${randomUUID()}`;
    await file(one, shared);
    await file(two, shared);
    let holding!: () => void;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (holding = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    // Both rows are held, as saves would hold them, so the two deletes start together when they are let go
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "bots" WHERE "id" IN (${one}, ${two}) FOR KEY SHARE`;
      holding();
      await released;
    });
    await held;
    const deleting = [one, two].map((id) => deleteWithBotData({ id }, (tx) => tx.bot.deleteMany({ where: { id } })));
    await settle();
    release();
    await Promise.all([holder, ...deleting]);

    expect(await queuedFor([one, two])).toEqual([shared]);
    await prisma.botFileRemoval.deleteMany({ where: { botId: { in: [one, two] } } });
  });

  it('takes the data of every bot in a deleted world', async () => {
    const one = await newBot();
    const two = await newBot();
    await everythingFor(one);
    await everythingFor(two);

    await deleteWithBotData({ worldId }, (tx) => tx.world.delete({ where: { id: worldId } }));

    expect(await rowsOf(one)).toEqual(NOTHING);
    expect(await rowsOf(two)).toEqual(NOTHING);
  });

  /** Starts the delete while another transaction holds the lock every bot delete takes first, does `meanwhile`, then lets the delete go on. */
  async function whileDeleteWaits(deleting: () => Promise<unknown>, meanwhile: () => Promise<unknown>) {
    let holding!: () => void;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (holding = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    const holder = prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('bot-files-delete', 0))`;
      holding();
      await released;
    });
    await held;
    const done = deleting();
    await settle();
    await meanwhile();
    release();
    await Promise.all([holder, done]);
  }

  const move = (botId: string, to: string) => prisma.bot.update({ where: { id: botId }, data: { roomId: to } });
  const newRoom = async (slug: string, world = worldId) => (await prisma.room.create({ data: { worldId: world, slug, name: slug } })).id;
  const drop = {
    room: () => deleteWithBotData({ roomId }, (tx) => tx.room.delete({ where: { id: roomId } })),
    world: () => deleteWithBotData({ worldId }, (tx) => tx.world.delete({ where: { id: worldId } })),
    universe: () => deleteWithBotData({ universeId }, (tx) => tx.universe.delete({ where: { id: universeId } })),
  };

  it.each(['room', 'world', 'universe'] as const)('takes the bots a deleted %s really held: one moved away keeps everything, one moved in leaves nothing behind', async (what) => {
    const away = await prisma.universe.create({ data: { slug: `away-${randomUUID().slice(0, 8)}`, name: 'Away', ownerId, isPublic: true } });
    const awayWorld = (await prisma.world.create({ data: { universeId: away.id, slug: 'w', name: 'W' } })).id;
    const elsewhere = await newRoom('elsewhere', awayWorld);
    const stays = await newBot();
    const leaves = await newBot();
    const arrives = await newBot();
    await move(arrives, elsewhere);
    for (const id of [stays, leaves, arrives]) await everythingFor(id);
    const kept = `kept-${randomUUID()}`;
    await file(leaves, kept);

    await whileDeleteWaits(drop[what], async () => {
      await move(leaves, elsewhere);
      await move(arrives, roomId);
    });

    expect(await rowsOf(stays)).toEqual(NOTHING);
    expect(await rowsOf(arrives)).toEqual(NOTHING);
    expect(await rowsOf(leaves)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(await prisma.bot.findMany({ where: { id: { in: [stays, leaves, arrives] } }, select: { id: true } })).toEqual([{ id: leaves }]);
    expect(await queuedFor([leaves])).toEqual([]);
    await prisma.universe.delete({ where: { id: away.id } });
  });

  it('refuses a move into a room that is being deleted, so the bot stays where it was with what it remembers', async () => {
    const other = await newRoom('other');
    const inside = await newBot();
    const late = await newBot();
    await move(late, other);
    await everythingFor(late);
    let moving!: Promise<unknown>;

    await deleteWithBotData({ roomId }, async (tx) => {
      moving = move(late, roomId).then(() => 'moved', () => 'refused');
      await settle();
      return tx.room.delete({ where: { id: roomId } });
    });

    expect(await moving).toBe('refused');
    expect(await rowsOf(late)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(await prisma.bot.findUnique({ where: { id: late }, select: { roomId: true } })).toEqual({ roomId: other });
    expect(await prisma.bot.findUnique({ where: { id: inside } })).toBeNull();
  });

  it('finishes when a bot is being moved between two rooms of the world that is being deleted', async () => {
    const other = await newRoom('other');
    const botId = await newBot();
    await everythingFor(botId);
    let holding!: () => void;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (holding = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    const moving = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "bots" WHERE "id" = ${botId} FOR UPDATE`;
      holding();
      await released;
      await tx.bot.update({ where: { id: botId }, data: { roomId: other } });
    });
    await held;
    const deleting = drop.world();
    await settle();
    release();
    await Promise.all([moving, deleting]);

    expect(await rowsOf(botId)).toEqual(NOTHING);
  });

  describe('for someone whose right to delete ends while the delete waits', () => {
    let managerId = '';
    const gone = () => (getSessionUser as jest.Mock).mockResolvedValue(null);

    beforeAll(async () => {
      managerId = (await prisma.user.create({ data: { uuid: `man-${tag}`, email: `man-${tag}@example.test`, name: 'Manager' } })).id;
    });
    afterAll(async () => {
      await prisma.user.deleteMany({ where: { id: managerId } });
    });
    afterEach(gone);

    const signIn = (id: string) => (getSessionUser as jest.Mock).mockResolvedValue({ id, email: `man-${tag}@example.test`, isSuperAdmin: false });
    const asManager = async () => {
      await prisma.worldMember.create({ data: { worldId, userId: managerId, tags: ['admin'] } });
      signIn(managerId);
    };
    const revoke = () => prisma.worldMember.deleteMany({ where: { worldId, userId: managerId } });

    const routes = {
      bot: (botId: string) => deleteBotRoute(request('session', `/api/bots/${botId}`, 'DELETE'), params(botId)),
      configuration: (botId: string) => deleteConfigurationRoute(request('session', `/api/bots/configuration/${botId}`, 'DELETE'), params(botId)),
      room: () => deleteRoomRoute(request('session', `/api/admin/rooms/${roomId}`, 'DELETE'), params(roomId)),
    };

    async function refused(botId: string, deleting: () => Promise<Response>, meanwhile: () => Promise<unknown>) {
      await everythingFor(botId);
      const only = `only-${randomUUID()}`;
      await file(botId, only);
      let answer!: Response;

      await whileDeleteWaits(async () => (answer = await deleting()), meanwhile);

      expect(answer.status).toBe(403);
      expect(await prisma.bot.count({ where: { id: botId } })).toBe(1);
      expect(await rowsOf(botId)).toEqual([1, 1, 1, 1, 1, 1]);
      expect(await queuedFor([botId])).toEqual([]);
    }

    it.each(['bot', 'configuration', 'room'] as const)('deletes nothing through the %s delete once the role is taken away', async (what) => {
      const botId = await newBot();
      await asManager();
      await refused(botId, () => routes[what](botId), revoke);
    });

    it.each(['bot', 'configuration'] as const)('deletes nothing through the %s delete once the bot was moved to a world they do not manage', async (what) => {
      const elsewhere = (await prisma.world.create({ data: { universeId, slug: 'other', name: 'Other' } })).id;
      const there = await newRoom('there', elsewhere);
      const botId = await newBot();
      await asManager();
      await refused(botId, () => routes[what](botId), () => move(botId, there));
    });

    it('deletes nothing through the world delete once the universe has another owner', async () => {
      const botId = await newBot();
      signIn(ownerId);
      await refused(
        botId,
        () => deleteWorldRoute(request('session', `/api/admin/worlds/${worldId}`, 'DELETE'), params(worldId)),
        () => prisma.universe.update({ where: { id: universeId }, data: { ownerId: managerId } }),
      );
    });

    it.each(['a manager', 'the admin token', 'the world\'s owner', 'the universe\'s owner'])('says not found, not forbidden, when it went while %s was deleting it', async (who) => {
      const home = (await prisma.universe.create({ data: { slug: `twice-${randomUUID()}`, name: 'Twice', ownerId } })).id;
      const world = (await prisma.world.create({ data: { universeId: home, slug: 'w', name: 'W' } })).id;
      const room = await newRoom('twice', world);
      let deleting: () => Promise<Response>;
      let meanwhile: () => Promise<unknown> = () => prisma.room.delete({ where: { id: room } });
      if (who === 'a manager') {
        await prisma.worldMember.create({ data: { worldId: world, userId: managerId, tags: ['admin'] } });
        signIn(managerId);
        deleting = () => deleteRoomRoute(request('session', `/api/admin/rooms/${room}`, 'DELETE'), params(room));
      } else if (who === 'the admin token') {
        deleting = () => deleteRoomRoute(request(ADMIN_TOKEN, `/api/admin/rooms/${room}`, 'DELETE'), params(room));
      } else if (who === 'the world\'s owner') {
        signIn(ownerId);
        deleting = () => deleteWorldRoute(request('session', `/api/admin/worlds/${world}`, 'DELETE'), params(world));
        meanwhile = () => prisma.world.delete({ where: { id: world } });
      } else {
        signIn(ownerId);
        deleting = () => deleteUniverseRoute(request('session', `/api/admin/universes/${home}`, 'DELETE'), params(home));
        meanwhile = () => prisma.universe.delete({ where: { id: home } });
      }
      let answer!: Response;

      await whileDeleteWaits(async () => (answer = await deleting()), meanwhile);

      expect(answer.status).toBe(404);
      await prisma.universe.deleteMany({ where: { id: home } });
    });

    it('still deletes for someone whose role stays', async () => {
      const botId = await newBot();
      await everythingFor(botId);
      await asManager();

      expect((await routes.bot(botId)).status).toBe(204);
      expect(await rowsOf(botId)).toEqual(NOTHING);
    });
  });

  it.each(['before', 'after'])('keeps everything when the delete fails %s it has written', async (when) => {
    const botId = await newBot();
    await everythingFor(botId);
    const only = `only-${randomUUID()}`;
    await file(botId, only);

    await expect(
      deleteWithBotData({ roomId }, async (tx) => {
        if (when === 'after') await tx.bot.deleteMany({ where: { id: botId } });
        throw new Error('refused');
      }),
    ).rejects.toThrow('refused');

    expect(await prisma.bot.count({ where: { id: botId } })).toBe(1);
    expect(await rowsOf(botId)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(await queuedFor([botId])).toEqual([]);
  });

  it('knows a stored file by its id also where only a link names it, when deciding what leaves with a deleted bot', async () => {
    const gone = await newBot();
    const stays = await newBot();
    const [linked, rowLinked, listedByLink, listedByPath, alone] = [1, 2, 3, 4, 5].map(() => `${randomUUID()}.pdf`);
    const link = (id: string) => `https://play.example/uploader/upload-file/${id}?v=1#top`;
    const sent = (botId: string, data: Record<string, unknown>) =>
      prisma.botFile.create({ data: { botId, number: ++fileNumber, source: 'person', kind: 'document', name: 'notes.txt', chatKind: 'dm', chatRef: 'dm-1', ...data } });
    // Sent to the deleted bot and kept only as a link
    await sent(gone, { url: link(linked) });
    // A link somewhere else is no upload of ours, whatever it ends in
    await sent(gone, { url: `https://elsewhere.example/a/${randomUUID()}.pdf` });
    // The bot that stays opens the same stored file through a link
    await sent(gone, { bucket: 'chat', fileId: rowLinked });
    await sent(stays, { url: link(rowLinked) });
    // Lists of what was shared nearby name it, by a link or by a path under another bucket
    await sent(gone, { bucket: 'chat', fileId: listedByLink });
    await sent(gone, { bucket: 'chat', fileId: listedByPath });
    const listed = (itemKey: string, data: { link?: string; fileId?: string }) =>
      prisma.nearbySharedItem.create({ data: { userId: ownerId, itemKey, kind: 'file', name: 'n', senderName: 's', sentAt: new Date(), ...data } });
    await listed(`a-${tag}`, { link: link(listedByLink) });
    await listed(`b-${tag}`, { fileId: `other/${listedByPath}` });
    await sent(gone, { bucket: 'chat', fileId: alone });

    await deleteWithBotData({ id: gone }, (tx) => tx.bot.deleteMany({ where: { id: gone } }));

    expect((await queuedFor([gone])).sort()).toEqual([linked, rowLinked, alone, listedByLink, listedByPath].sort());
    expect((await handedOut(gone)).sort()).toEqual([linked, alone].sort());
    // and the one a remaining link names is not handed out while it does
    await prisma.botFile.deleteMany({ where: { botId: stays } });
    expect((await handedOut(gone)).sort()).toEqual([linked, alone, rowLinked].sort());
    await prisma.nearbySharedItem.deleteMany({ where: { itemKey: { in: [`a-${tag}`, `b-${tag}`] } } });
    expect((await handedOut(gone)).sort()).toEqual([linked, alone, rowLinked, listedByLink, listedByPath].sort());
    await prisma.botFileRemoval.deleteMany({ where: { botId: gone } });
  });

  it('writes nothing a bot server still sends for a deleted bot', async () => {
    const botId = await newBot();
    await deleteWithBotData({ id: botId }, (tx) => tx.bot.deleteMany({ where: { id: botId } }));

    await save(botId, 'ann');
    const chat = await saveConversation(request(SERVICE_TOKEN, `/api/bots/${botId}/conversations`, 'POST', { userUuid: 'ann', isGuest: true, messages: [{ sender: 'user', message: 'hi', timestamp: 1 }], startedAt: Date.now() }), params(botId));
    await forgetItemKey(botId, 'ann', ITEM_KEY, 'fact');

    await saveTestResult(request(SERVICE_TOKEN, '/api/bots/test/results', 'POST', { testId: randomUUID(), botId, results: {}, passed: true }));
    await saveMetrics(request(SERVICE_TOKEN, '/api/bots/metrics', 'POST', { metrics: [{ botId, timestamp: Date.now(), metrics: { responseTime: 5 } }] }));
    await settle();

    expect(await chat.json()).toEqual({ conversationId: null, status: 'gone' });
    expect(await rowsOf(botId)).toEqual(NOTHING);
  });

  it('removes a save that was still being written when the bot was deleted', async () => {
    const botId = await newBot();
    let holding!: () => void;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (holding = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    const saving = saveMemoryRow(botId, 'ann', null, async (tx) => {
      holding();
      await released;
      return tx.botsMemory.create({ data: { botId, userUuid: 'ann' } });
    });
    await held;
    const deleting = deleteWithBotData({ id: botId }, (tx) => tx.bot.deleteMany({ where: { id: botId } }));
    await settle(); // the delete is now waiting for the save
    release();
    await Promise.all([saving, deleting]);

    expect(await rowsOf(botId)).toEqual(NOTHING);
  });

  it('does not let a save that is being written while all memory is deleted survive it', async () => {
    const botId = await newBot();
    await remember(botId, 'ann');
    let holding!: () => void;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (holding = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    const saving = saveMemoryRow(botId, 'new', null, async (tx) => {
      const row = await tx.botsMemory.create({ data: { botId, userUuid: 'new' } });
      holding();
      await released;
      return row;
    });
    await held;
    const cleaning = clean('deleteAll=true');
    await settle(); // the clean-up is now waiting for the save
    release();
    await Promise.all([saving, cleaning]);

    expect(await prisma.botsMemory.count({ where: { botId } })).toBe(0);
  });

  it('cleans up by when a memory was last written, and tells the bot server to drop those people', async () => {
    const botId = await newBot();
    const longAgo = new Date(Date.now() - 90 * DAY);
    await remember(botId, 'quiet', longAgo);
    await remember(botId, 'regular', new Date(), longAgo);

    const shown = await (await preview(request(ADMIN_TOKEN, '/api/bots/memory/cleanup/preview?olderThanDays=30', 'GET'))).json();
    const done = await clean('olderThanDays=30');

    expect(done.deletedCount).toBe(shown.willDelete.rowCount);
    expect((await prisma.botsMemory.findMany({ where: { botId } })).map((row) => row.userUuid)).toEqual(['regular']);
    expect((await prisma.botMemoryForget.findMany({ where: { botId } })).map((row) => row.userUuid)).toEqual(['quiet']);

    // The bot server still holds them and saves: it is skipped, and told to drop them
    const answer = await save(botId, 'quiet');
    expect(answer.forget?.userUuids).toEqual(['quiet']);
    expect(await prisma.botsMemory.count({ where: { botId, userUuid: 'quiet' } })).toBe(0);

    // Once it reports that, what they say next is remembered again
    await reportDropped(request(SERVICE_TOKEN, `/api/bots/memory/${botId}/forgotten`, 'POST', { ids: answer.forget!.rows.map((row) => row.id) }), params(botId));
    // A save that arrives within a moment of the report still counts as sent before it
    await settle();
    await save(botId, 'quiet');
    expect(await prisma.botsMemory.count({ where: { botId, userUuid: 'quiet' } })).toBe(1);
  });

  it('hands no bot server the id of a row kept as history or set apart', async () => {
    const botId = await newBot();
    const longAgo = new Date(Date.now() - 90 * DAY);
    await remember(botId, `earlier-${'a'.repeat(32)}`, longAgo);
    await remember(botId, `apart-${'b'.repeat(32)}-someone`, longAgo);

    await clean('olderThanDays=30');

    expect(await prisma.botsMemory.count({ where: { botId } })).toBe(0);
    expect(await prisma.botMemoryForget.count({ where: { botId } })).toBe(0);
  });

  it('leaves one Forget of everyone per bot when all memory is deleted, and none for a bot that is gone', async () => {
    const botId = await newBot();
    // Nothing saved yet: the bot server may still hold someone
    const unsaved = await newBot();
    await remember(botId, 'ann');
    await remember(botId, 'bo');
    const orphan = randomUUID();
    bots.push(orphan);
    await remember(orphan, 'ann');

    await clean('deleteAll=true');

    expect(await prisma.botsMemory.count({ where: { botId: { in: [botId, orphan] } } })).toBe(0);
    const forgets = await prisma.botMemoryForget.findMany({ where: { botId: { in: [botId, unsaved, orphan] } } });
    expect(forgets.map((row) => [row.botId, row.userUuid]).sort()).toEqual([[botId, null], [unsaved, null]].sort());
  });

  it('hands a large clean-up to the bot server in reports it can acknowledge', async () => {
    const botId = await newBot();
    await prisma.botMemoryForget.createMany({ data: Array.from({ length: FORGET_BATCH + 1 }, (_, index) => ({ botId, userUuid: `person-${index}` })) });

    const first = forgetNotice(await takeForgets(botId), { savedIds: true })!;
    expect(first.rows).toHaveLength(FORGET_BATCH);
    expect(first.userUuids).toHaveLength(FORGET_BATCH);
    const report = await reportDropped(request(SERVICE_TOKEN, `/api/bots/memory/${botId}/forgotten`, 'POST', { ids: first.rows.map((row) => row.id) }), params(botId));

    expect(report.status).toBe(200);
    expect(forgetNotice(await takeForgets(botId), { savedIds: true })!.rows).toHaveLength(1);
  });

  // A bot server that numbers Forgets must not take one it was not sent for heard (#1212)
  it('never counts a Forget it left for the next batch as heard', async () => {
    const botId = await newBot();
    await prisma.botMemoryForget.createMany({ data: Array.from({ length: FORGET_BATCH + 1 }, (_, index) => ({ botId, userUuid: `person-${index}` })) });
    const asker = { savedIds: true };

    const first = await forgetsNotHeard(botId, asker, { number: 0 });
    expect(first.forget!.rows).toHaveLength(FORGET_BATCH);
    await reportDropped(request(SERVICE_TOKEN, `/api/bots/memory/${botId}/forgotten`, 'POST', { ids: first.forget!.rows.map((row) => row.id) }), params(botId));
    const second = await forgetsNotHeard(botId, asker, { number: first.heard });

    const told = new Set([...first.forget!.rows, ...second.forget!.rows].map((row) => row.userUuid));
    expect(told.size).toBe(FORGET_BATCH + 1);
  });

  it('leaves no Forget for a row no bot server holds', async () => {
    const botId = await newBot();
    const longAgo = new Date(Date.now() - 90 * DAY);
    await remember(botId, `apart-${tag}-${botId}`, longAgo);
    await remember(botId, 'quiet', longAgo);

    await clean('olderThanDays=30');

    expect(await prisma.botsMemory.count({ where: { botId } })).toBe(0);
    expect((await prisma.botMemoryForget.findMany({ where: { botId } })).map((row) => row.userUuid)).toEqual(['quiet']);
  });

  // A Forget takes the Brick's Forget numbers, then rows. The clean-up takes the numbers first too, so neither stops the other
  it.each(['deleteAll=true', 'olderThanDays=30'])('lets a Forget being pressed finish before it cleans up (%s)', async (query) => {
    const botId = await newBot();
    await remember(botId, 'ann', new Date(Date.now() - 90 * DAY));

    let cleaning: Promise<unknown> = Promise.resolve();
    await prisma.$transaction(
      async (tx) => {
        await lockForgetNumbers(tx, botId);
        cleaning = clean(query);
        await new Promise((resolve) => setTimeout(resolve, 500));
        await tx.botsMemory.deleteMany({ where: { botId } });
        await tx.botMemoryForget.create({ data: { botId, userUuid: null } });
      },
      { timeout: 30_000 },
    );
    await cleaning;

    expect(await prisma.botsMemory.count({ where: { botId } })).toBe(0);
  });

  // A rename holds the rooms and then asks for the world (lib/room-wam.ts)
  it('takes a world\'s rooms before the world, as a rename does, so neither stops the other', async () => {
    await newBot();
    let deleting: Promise<unknown> = Promise.resolve();
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM rooms WHERE world_id = ${worldId} ORDER BY id FOR NO KEY UPDATE`;
        deleting = deleteWithBotData({ worldId }, (run) => run.world.delete({ where: { id: worldId } }));
        await new Promise((resolve) => setTimeout(resolve, 500));
        await tx.$queryRaw`SELECT id FROM worlds WHERE id = ${worldId} FOR UPDATE`;
      },
      { timeout: 30_000 },
    );
    await deleting;

    expect(await prisma.world.count({ where: { id: worldId } })).toBe(0);
  });

  it('answers a save normally with more waiting Forgets than one notice holds, the one for everyone first', async () => {
    const botId = await newBot();
    await prisma.botMemoryForget.createMany({ data: Array.from({ length: 520 }, (_, index) => ({ botId, userUuid: `person-${index}` })) });
    await prisma.botMemoryForget.create({ data: { botId, userUuid: null } });

    const { forget } = await save(botId, 'ann'); // the helper checks the answer is 200

    expect(forget!.everyone).toBe(true);
    expect(forget!.rows).toHaveLength(FORGET_BATCH);
    expect(forget!.rows[0]).toMatchObject({ userUuid: null });
  });

  /** Holds a lock in a transaction of its own until released, so that two requests can be stopped where they would cross. */
  async function holding(take: (tx: Prisma.TransactionClient) => Promise<unknown>): Promise<() => Promise<void>> {
    let release: () => void = () => undefined;
    let taken: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (taken = resolve));
    const blocker = prisma.$transaction(async (tx) => {
      await take(tx);
      taken();
      await new Promise<void>((resolve) => (release = resolve));
    });
    await held;
    return async () => {
      release();
      await blocker;
    };
  }

  const deleteNow = (botId: string) => deleteWithBotData({ id: botId }, (tx) => tx.bot.delete({ where: { id: botId } }));

  it.each(['everyone', 'one person'])('takes turns with a delete of the Brick when a manager presses Forget for %s', async (whom) => {
    await prisma.universe.update({ where: { id: universeId }, data: { hideBotConversations: true } });
    const botId = await newBot();
    await remember(botId, 'ann');
    await prisma.botFile.create({ data: { botId, number: ++fileNumber, source: 'person', kind: 'document', name: 'notes.txt', chatKind: 'dm', chatRef: 'dm-1', bucket: 'chat', fileId: `forget-${whom}-${tag}`, personRef: 'ann' } });
    const row = await prisma.botsMemory.findFirstOrThrow({ where: { botId } });
    // The Forget is stopped with her memory in hand, and the delete arrives then
    const release = await holding((tx) => tx.$queryRaw`SELECT 1 FROM "bots_memory" WHERE "id" = ${row.id} FOR UPDATE`);
    // The owner of the universe presses it
    jest.mocked(getSessionUser).mockResolvedValue({ id: ownerId, uuid: `del-${tag}`, email: `del-${tag}@example.test`, name: 'Owner', tags: [] } as never);
    const forget = managerForget(request('', `/api/bots/${botId}/forget`, 'POST', whom === 'everyone' ? { everyone: true } : { memoryId: row.id }), params(botId));
    await settle();
    const gone = deleteNow(botId);
    await settle();
    await release();
    const [response] = await Promise.all([forget, gone]);
    jest.mocked(getSessionUser).mockResolvedValue(null);
    expect(response.status).toBe(200);
    expect(await rowsOf(botId)).toEqual(NOTHING);
    expect(await notesOf(botId)).toBe(0);
  });

  it('leaves no Forget behind when their own Forget and a delete of the Brick cross', async () => {
    const botId = await newBot();
    await remember(botId, `del-${tag}`);
    const who = (await rememberingOf(ownerId))!;
    const release = await holding((tx) => lockForgetNumbers(tx, botId));
    const forget = forgetMyEverything(botId, who);
    await settle();
    const gone = deleteNow(botId);
    await settle();
    await release();
    await Promise.all([forget, gone]);
    expect(await rowsOf(botId)).toEqual(NOTHING);
    expect(await notesOf(botId)).toBe(0);
  });

  it('forgets nothing and leaves nothing for a Brick that went first', async () => {
    const botId = await newBot();
    await deleteNow(botId);
    expect(await forgetMyEverything(botId, (await rememberingOf(ownerId))!)).toBe(0);
    expect(await rowsOf(botId)).toEqual(NOTHING);
  });

  it('cleans up a group of Bricks at a time, so it never needs more locks than Postgres has', async () => {
    const many = Array.from({ length: 1001 }, () => randomUUID());
    await prisma.bot.createMany({ data: many.map((id) => ({ id, roomId, name: 'Guide', createdById: ownerId })) });
    bots.push(...many);
    await remember(many[0], 'ann');
    await remember(many[1000], 'bo');
    // And what a Brick that is gone left behind
    const left = randomUUID();
    bots.push(left);
    await remember(left, 'cy');
    const transaction = jest.spyOn(prisma, '$transaction');
    const answer = await clean('deleteAll=true');
    expect(transaction.mock.calls.length).toBeGreaterThan(1);
    transaction.mockRestore();
    expect(answer.deletedCount).toBe(3);
    expect(await prisma.botsMemory.count({ where: { botId: { in: bots } } })).toBe(0);
    expect(await prisma.botMemoryForget.count({ where: { botId: { in: many }, userUuid: null } })).toBe(many.length);
    expect(await prisma.botMemoryForget.count({ where: { botId: left } })).toBe(0);
  });

  it.each([
    ['deleteAll=true', '“Delete all” stopped before it finished. If you try again, you’ll also delete anything saved since the last attempt.'],
    ['olderThanDays=30', 'The clean-up stopped. Check the number of days before trying again.'],
  ])('says that it stopped when a later group of a clean-up fails (%s)', async (query, message) => {
    const many = Array.from({ length: 1001 }, () => randomUUID()).sort();
    await prisma.bot.createMany({ data: many.map((id) => ({ id, roomId, name: 'Guide', createdById: ownerId })) });
    bots.push(...many);
    const old = new Date(Date.now() - 90 * DAY);
    // One in the first group, one in the second
    await remember(many[0], 'ann', old);
    await remember(many[1000], 'bo', old);
    // No rows other tests left
    await prisma.botsMemory.deleteMany({ where: { botId: { notIn: [many[0], many[1000]] } } });
    const real = prisma.$transaction.bind(prisma);
    let calls = 0;
    // The second group's transaction fails. An age clean-up takes only the Bricks with old rows, so it needs them all for two groups
    if (query !== 'deleteAll=true') {
      const between = many.slice(1, 1000);
      await prisma.botsMemory.createMany({ data: between.map((botId) => ({ botId, userUuid: 'cy', memories: {}, updatedAt: old })) });
    }
    const transaction = jest.spyOn(prisma, '$transaction').mockImplementation(((...args: Parameters<typeof real>) => (++calls > 1 ? Promise.reject(new Error('gone away')) : real(...args))) as typeof prisma.$transaction);
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await cleanUp(request(ADMIN_TOKEN, `/api/bots/memory/cleanup?${query}`, 'DELETE'));
    transaction.mockRestore();
    quiet.mockRestore();
    expect(response.status).toBe(500);
    expect((await response.json()).error).toBe(message);

    if (query === 'deleteAll=true') return;
    // Saved since, where the clean-up had finished: running it again does the rest and leaves this
    await remember(many[0], 'new');
    await clean(query);
    expect((await prisma.botsMemory.findMany({ where: { botId: { in: many } }, select: { userUuid: true } })).map((row) => row.userUuid)).toEqual(['new']);
  });

  it.each(['by its id', 'by a link'])('keeps a nearby file when the two bots that have it are deleted one at a time (nearby row %s)', async (how) => {
    const direct = await newBot();
    const around = await newBot();
    const id = `${randomUUID()}.pdf`;
    await file(direct, id);
    const kept = how === 'by its id' ? { bucket: 'chat', fileId: id } : { url: `https://play.example/uploader/upload-file/${id}` };
    await prisma.botFile.create({ data: { botId: around, number: ++fileNumber, source: 'person', kind: 'document', name: 'notes.txt', chatKind: 'nearby', chatRef: 'bubble', ...kept } });

    await deleteNow(direct);
    await deleteNow(around);

    expect(await prisma.botFileRemoval.count({ where: { fileId: id } })).toBe(0);
  });

  it('gives a removal already listed the same month\'s end, keeps an earlier one, and leaves one a person asked for', async () => {
    const gone = await newBot();
    const [bare, sooner, asked] = ['bare', 'sooner', 'asked'].map((name) => `${name}-${randomUUID()}`);
    for (const fileId of [bare, sooner, asked]) await file(gone, fileId);
    const tomorrow = new Date(Date.now() + DAY);
    await prisma.botFileRemoval.createMany({
      data: [
        { botId: gone, bucket: 'chat', fileId: bare, waitsForLists: true },
        { botId: gone, bucket: 'chat', fileId: sooner, waitsForLists: true, listsHoldUntil: tomorrow },
        { botId: gone, bucket: 'chat', fileId: asked },
      ],
    });

    await deleteNow(gone);

    const until = async (fileId: string) => (await prisma.botFileRemoval.findFirstOrThrow({ where: { fileId } })).listsHoldUntil;
    expect(Math.round(((await until(bare))!.getTime() - Date.now()) / DAY)).toBe(LISTS_HOLD_DAYS);
    expect(await until(sooner)).toEqual(tomorrow);
    expect(await until(asked)).toBeNull();
    await prisma.botFileRemoval.deleteMany({ where: { botId: gone } });
  });

  it.each(['waiting', 'already reported'])('writes nothing when a clean-up deletes the row after the save looked, its Forget %s', async (state) => {
    const botId = await newBot();
    await remember(botId, 'ann');
    const saved = await saveMemoryRow(
      botId,
      'ann',
      { personalInfo: { name: 'ann' } },
      async (tx) => {
        // The clean-up, between the save's look and its write: it takes no person's lock
        await prisma.botsMemory.deleteMany({ where: { botId } });
        if (state === 'waiting') await prisma.botMemoryForget.create({ data: { botId, userUuid: 'ann' } });
        else await prisma.botMemoryForgetDone.create({ data: { botId, userUuid: 'ann', number: 1, doneAt: (await prisma.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS "now"`)[0].now } });
        return tx.botsMemory.create({ data: { botId, userUuid: 'ann', memories: {} } });
      },
      performance.now(),
    );
    expect(saved).toBe(false);
    expect(await prisma.botsMemory.count({ where: { botId } })).toBe(0);
  });

  it.each(['a save', 'a Forget of one thing', 'their own Forget'])('does not hold the Brick while %s waits for the person\'s lock', async (what) => {
    const botId = await newBot();
    const who = (await rememberingOf(ownerId))!;
    const userUuid = who.refs[0];
    await remember(botId, userUuid);
    const release = await holding((tx) => lockPeople(tx, botId, [userUuid]));
    const going =
      what === 'a save'
        ? saveMemoryRow(botId, userUuid, { personalInfo: { name: 'x' } }, async () => true)
        : what === 'a Forget of one thing'
          ? forgetItemKey(botId, userUuid, ITEM_KEY, 'fact')
          : forgetMyEverything(botId, who);
    await settle();
    // What a delete of the bot does: whoever holds the person's lock may be waiting for that delete
    await expect(prisma.$transaction((tx) => tx.$queryRaw`SELECT 1 FROM "bots" WHERE "id" = ${botId} FOR UPDATE NOWAIT`)).resolves.toHaveLength(1);
    await release();
    await going;
  });

  it('answers when a clean-up left more waiting Forgets than one call takes arguments', async () => {
    const botId = await newBot();
    await prisma.botMemoryForget.createMany({ data: Array.from({ length: 150_000 }, (_, index) => ({ botId, userUuid: `person-${index}` })) });

    const answer = await forgetsNotHeard(botId, { savedIds: true }, { number: 0 });

    expect(answer.forget!.rows).toHaveLength(FORGET_BATCH);
    await prisma.botMemoryForget.deleteMany({ where: { botId } });
  }, 60_000);

  it('gets every Forget to a bot server that one it cannot be told holds back', async () => {
    const botId = await newBot();
    // Somebody this bot server cannot be named to yet, asked for first, and more others than one batch carries
    await prisma.botMemoryForget.create({ data: { botId, userUuid: `unverified-${'b'.repeat(32)}` } });
    await prisma.botMemoryForget.createMany({ data: Array.from({ length: FORGET_BATCH + 100 }, (_, i) => ({ botId, userUuid: `person-${i}` })) });
    const told = new Set<string>();
    let from = { number: 0 };
    for (let round = 0; round < 3; round++) {
      const answer = await forgetsNotHeard(botId, { savedIds: false }, from);
      const ids = answer.forget?.rows.map((row) => row.id) ?? [];
      ids.forEach((id) => told.add(id));
      await acknowledgeForgets(botId, ids);
      from = { number: answer.heard };
    }
    expect(told.size).toBe(FORGET_BATCH + 100);
  });

  it('deletes a world when a bot that came in moves again and crosses it', async () => {
    const elsewhere = await prisma.world.create({ data: { universeId, slug: 'other', name: 'Other' } });
    const outside = (await prisma.room.create({ data: { worldId: elsewhere.id, slug: 'out', name: 'Out' } })).id;
    // Its id is the lowest, so the delete waits for it before it holds any room
    const first = (await prisma.room.create({ data: { id: `00000000-${randomUUID().slice(9)}`, worldId, slug: 'first', name: 'First' } })).id;
    const botId = await newBot();
    await prisma.bot.update({ where: { id: botId }, data: { roomId: outside } });
    await remember(botId, 'ann');
    const release = await holding((tx) => tx.$queryRaw`SELECT 1 FROM "rooms" WHERE "id" = ${first} FOR UPDATE`);
    const gone = deleteWithBotData({ worldId }, (tx) => tx.world.delete({ where: { id: worldId } }));
    await settle();
    // Comes in while the delete is taking its locks
    await prisma.bot.update({ where: { id: botId }, data: { roomId } });
    // And is moved again: the move holds the bot, then asks for the room it goes to
    let move: () => void = () => undefined;
    const go = new Promise<void>((resolve) => (move = resolve));
    const moving = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "bots" WHERE "id" = ${botId} FOR UPDATE`;
      await go;
      await tx.bot.update({ where: { id: botId }, data: { roomId: first } });
    });
    await settle();
    await release();
    await settle();
    move();
    await Promise.all([moving, gone]);
    expect(await prisma.world.count({ where: { id: worldId } })).toBe(0);
    expect(await rowsOf(botId)).toEqual(NOTHING);
  });
});
