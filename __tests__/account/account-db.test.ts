/**
 * "Download my data" and "Delete my account" against a real database (Orbit #508, #509). Runs only with ROLES_DB_TEST=yes and
 * a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/account
 */
import * as Sentry from '@sentry/nextjs';
import { randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { NextRequest } from 'next/server';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn(), captureMessage: jest.fn() }));
jest.mock('@/lib/oidc', () => ({ authenticateRequest: jest.fn(), getOidcConfig: jest.fn() }));
jest.mock('@/lib/artifact-storage', () => {
  const stored = new Map<string, Uint8Array>();
  return {
    stored,
    artifactFiles: {
      put: async (key: string, body: Uint8Array) => void stored.set(key, Buffer.from(body)),
      get: async (key: string) => Buffer.from(stored.get(key) ?? []).toString(),
      read: async (key: string) => {
        const found = stored.get(key);
        if (!found) throw new Error('missing');
        return found;
      },
      copy: async () => undefined,
      remove: async (keys: string[]) => keys.forEach((key) => stored.delete(key)),
      urlFor: (key: string) => `https://files.test/${key}`,
    },
    artifactBucket: () => {
      throw new Error('no bucket in tests');
    },
  };
});

import { prisma } from '@/lib/db';
import { storedPlayerId } from '@/lib/player-id';
import { accountCode, personOf, signInCode } from '@/lib/account/ids';
import { eraseAccount } from '@/lib/account/erase';
import { deleteSentFile, pendingFileRemovals } from '@/lib/brick-files';
import { keepAccount, requestDeletion, sharedThings } from '@/lib/account/leaving';
import { fileState, makeFile, openFile, personRows, requestFile } from '@/lib/account/file';
import { orderedPair } from '@/lib/friends';
import { useAccountStore, type AccountStore } from '@/lib/account/file-store';
import { runCleanups } from '@/lib/account/cleanup';
import { reapplyErasures } from '@/lib/account/reapply';
import { joinUniverse } from '@/lib/universe-members';
import { claimBans } from '@/lib/account/bans';
import { ACCOUNT_DATA } from '@/lib/account/registry';
import { seal } from '@/lib/workbench/store';
import * as storage from '@/lib/artifact-storage';
import { authenticateRequest } from '@/lib/oidc';
import { sessionStore } from '@/lib/session-store';
import { reserveRoom } from '@/lib/meter-allowance';
import { GET as roomAccess } from '@/app/api/room/access/route';
import { GET as bootstrap } from '@/app/api/admin/bootstrap/route';
import { GET as myAccount } from '@/app/api/me/account/route';
import { POST as askToLeave } from '@/app/api/me/account/deletion/route';
import { DELETE as endStuck, GET as stuck, PATCH as unstick } from '@/app/api/admin/account-deletions/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const stored = (storage as unknown as { stored: Map<string, Uint8Array> }).stored;

const files = new Map<string, Buffer>();
const erasedList = new Map<string, { messages: string; cutoff: number }>();
const memory: AccountStore = {
  async put(key, body) {
    const chunks: Buffer[] = [];
    for await (const chunk of body) chunks.push(Buffer.from(chunk));
    files.set(key, Buffer.concat(chunks));
  },
  async get(key) {
    const found = files.get(key);
    if (!found) throw new Error('missing');
    return (async function* () {
      yield found;
    })();
  },
  async remove(key) {
    files.delete(key);
  },
  async noteErased(code, messages, cutoff) {
    erasedList.set(code, { messages, cutoff });
  },
  async erased() {
    return [...erasedList].map(([code, kept]) => ({ code, ...kept }));
  },
};

/** The entries of a ZIP, read from its central directory. */
function unzip(zip: Buffer): Map<string, Buffer> {
  const found = new Map<string, Buffer>();
  const end = zip.length - 22;
  expect(zip.readUInt32LE(end)).toBe(0x06054b50);
  let at = zip.readUInt32LE(end + 16);
  for (let i = 0; i < zip.readUInt16LE(end + 10); i++) {
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    const start = local + 30 + zip.readUInt16LE(local + 26);
    const data = zip.subarray(start, start + size);
    found.set(name, method === 8 ? inflateRawSync(data) : Buffer.from(data));
    at += 46 + nameLength;
  }
  return found;
}

/** Every text and JSON column of every table that still says one of these. */
async function mentions(needles: string[]): Promise<string[]> {
  const columns = await prisma.$queryRaw<{ table_name: string; column_name: string }[]>`
    SELECT table_name::text, column_name::text FROM information_schema.columns
    WHERE table_schema = 'public' AND data_type IN ('text', 'character varying', 'json', 'jsonb', 'ARRAY') AND table_name <> '_prisma_migrations'`;
  const found: string[] = [];
  for (const { table_name: table, column_name: column } of columns) {
    const where = needles.map((_, i) => `strpos(lower("${column}"::text), lower($${i + 1})) > 0`).join(' OR ');
    const [{ count }] = await prisma.$queryRawUnsafe<{ count: bigint }[]>(`SELECT count(*) AS count FROM "${table}" WHERE ${where}`, ...needles);
    if (Number(count) > 0) found.push(`${table}.${column}`);
  }
  return found.sort();
}

async function world(ownerId: string, tag: string) {
  const universe = await prisma.universe.create({ data: { slug: `u-${tag}`, name: `Universe ${tag}`, ownerId } });
  const made = await prisma.world.create({ data: { universeId: universe.id, slug: 'w', name: 'World' } });
  const room = await prisma.room.create({ data: { worldId: made.id, slug: 'r', name: 'Room' } });
  return { universe, world: made, room };
}

/** A person who is in a bit of everything, and one who stays. */
async function seed() {
  const tag = randomUUID().slice(0, 8);
  const email = `leaver-${tag}@example.com`;
  const chat = `@leaver-${tag}_example.com:chat.test`;
  const name = `Lina Leaver ${tag}`;
  const leaver = await prisma.user.create({ data: { uuid: `sub-leaver-${tag}`, email, name, matrixChatId: chat, isGuest: false, lastIpAddress: '203.0.113.9' } });
  const other = await prisma.user.create({ data: { uuid: `sub-other-${tag}`, email: `other-${tag}@example.com`, name: `Omar ${tag}`, matrixChatId: `@other-${tag}:chat.test`, isGuest: false } });

  const solo = await world(leaver.id, `solo-${tag}`);
  const theirs = await world(other.id, `theirs-${tag}`);
  const soloBot = await prisma.bot.create({ data: { name: 'Solo helper', roomId: solo.room.id } });
  const roomBot = await prisma.bot.create({ data: { name: 'Lobby helper', roomId: theirs.room.id } });
  const brick = await prisma.bot.create({ data: { name: 'My Brick', ownerId: leaver.id } });
  const otherBrick = await prisma.bot.create({ data: { name: 'Omar Brick', ownerId: other.id } });

  const talk = (botId: string, user: { id: string; uuid: string; name: string | null }) =>
    prisma.botsConversation.create({ data: { botId, userUuid: user.uuid, userId: user.id, userName: user.name, messages: [{ role: 'user', text: 'hello' }], startedAt: new Date(), endedAt: new Date(), messageCount: 1 } });
  const remember = (botId: string, userUuid: string, userId: string | null, text: string) =>
    prisma.botsMemory.create({ data: { botId, userUuid, userId, memories: { facts: [text] } } });
  await talk(roomBot.id, leaver);
  await talk(otherBrick.id, leaver);
  await talk(roomBot.id, other);
  await remember(roomBot.id, leaver.uuid, leaver.id, 'likes tea');
  await remember(otherBrick.id, storedPlayerId(email), null, 'likes maps');
  await remember(roomBot.id, other.uuid, other.id, 'likes coffee');
  await remember(brick.id, other.uuid, other.id, 'told the Brick something');
  await remember(soloBot.id, leaver.uuid, leaver.id, 'owner note');

  await prisma.worldMember.create({ data: { userId: leaver.id, worldId: theirs.world.id } });
  await prisma.userPreference.create({ data: { userId: leaver.id, key: 'language', value: 'ar' } });
  await prisma.visitCard.create({ data: { userId: leaver.id, links: [{ url: `mailto:${email}` }] } });
  await prisma.pushDevice.create({ data: { userId: leaver.id, endpoint: `https://push.test/${tag}`, p256dh: 'secret-p256dh', auth: 'secret-auth', label: 'Phone' } });
  await prisma.userNotice.create({ data: { userId: leaver.id, kind: 'hello', dedupeKey: tag, title: 'Hi', body: 'Hi' } });
  await prisma.follow.create({ data: { followerId: other.id, followingId: leaver.id } });
  await prisma.friendship.create({ data: { user1Id: leaver.id, user2Id: other.id, requestedById: leaver.id } });
  await prisma.favorite.create({ data: { userId: leaver.id, universeId: theirs.universe.id } });
  await prisma.roomAccess.create({
    data: { userId: leaver.id, userUuid: leaver.uuid, userEmail: email, userName: name, ipAddress: '203.0.113.9', universeId: theirs.universe.id, worldId: theirs.world.id, roomId: theirs.room.id, universeSlug: 'u', worldSlug: 'w', roomSlug: 'r', playUri: 'https://play.test/u/w/r' },
  });
  await prisma.report.create({ data: { worldId: theirs.world.id, reporterUserId: leaver.id, reporterUuid: leaver.uuid, reportedUuid: other.uuid, reportedUserId: other.id, comment: 'Rude' } });
  await prisma.report.create({ data: { worldId: theirs.world.id, reporterUserId: other.id, reporterUuid: other.uuid, reportedUuid: leaver.uuid, reportedUserId: leaver.id, comment: 'Loud' } });
  const ban = await prisma.ban.create({ data: { userId: leaver.id, worldId: theirs.world.id, reason: 'Loud', bannedById: other.id } });

  await prisma.botFile.create({ data: { botId: roomBot.id, number: 1, ownerId: leaver.id, personRef: leaver.uuid, source: 'person', kind: 'image', name: 'cat.png', chatKind: 'dm', chatRef: chat, bucket: 'chat', fileId: `cat-${tag}`, seenBy: [leaver.uuid] } });
  await prisma.botFile.create({ data: { botId: roomBot.id, number: 2, ownerId: other.id, personRef: other.uuid, source: 'person', kind: 'image', name: 'dog.png', chatKind: 'nearby', chatRef: 'bubble', bucket: 'chat', fileId: `dog-${tag}`, seenBy: [other.uuid, leaver.uuid] } });

  // Sent where others saw it, and one a Brick made for them in their own chat with it
  await prisma.botFile.create({ data: { botId: roomBot.id, number: 3, ownerId: leaver.id, personRef: leaver.uuid, source: 'person', kind: 'image', name: 'tree.png', chatKind: 'nearby', chatRef: 'bubble', bucket: 'chat', fileId: `tree-${tag}`, uploadProven: true, seenBy: [leaver.uuid, other.uuid] } });
  await prisma.botFile.create({ data: { botId: roomBot.id, number: 4, ownerId: leaver.id, personRef: leaver.uuid, source: 'bot', kind: 'document', name: 'plan.pdf', chatKind: 'dm', chatRef: chat, bucket: 'chat', fileId: `plan-${tag}`, uploadProven: true, seenBy: [leaver.uuid] } });

  // Nothing shows they uploaded this one: it may be somebody else's, so it stays in the uploader whatever they choose
  await prisma.botFile.create({ data: { botId: roomBot.id, number: 5, ownerId: leaver.id, personRef: leaver.uuid, source: 'person', kind: 'image', name: 'rose.png', chatKind: 'nearby', chatRef: 'bubble', bucket: 'chat', fileId: `rose-${tag}`, seenBy: [leaver.uuid] } });

  const artifact = await prisma.artifact.create({ data: { ownerId: leaver.id, makerBotId: brick.id, makerName: 'My Brick', title: 'My page', kind: 'page' } });
  const fileKey = `artifacts/${artifact.id}/1/index-${tag}.html`;
  await prisma.artifactVersion.create({ data: { artifactId: artifact.id, number: 1, fileKey, sizeBytes: 12, askedById: leaver.id, askedByName: name } });
  stored.set(fileKey, Buffer.from('<h1>mine</h1>'));

  await prisma.nearbySharedItem.create({ data: { userId: leaver.id, itemKey: `k1-${tag}`, kind: 'link', name: 'a link', senderName: `Omar ${tag}`, senderChatId: `@other-${tag}:chat.test`, sentAt: new Date(), withChatIds: [`@other-${tag}:chat.test`] } });
  await prisma.nearbySharedItem.create({ data: { userId: other.id, itemKey: `k2-${tag}`, kind: 'link', name: 'from Lina', senderName: name, senderChatId: chat, sentAt: new Date() } });
  await prisma.nearbySharedItem.create({ data: { userId: other.id, itemKey: `k3-${tag}`, kind: 'link', name: 'to Lina', senderName: `Omar ${tag}`, senderChatId: `@other-${tag}:chat.test`, sentAt: new Date(), withChatIds: [chat] } });

  const resultKey = `code-jobs/${tag}/result.ucj`;
  stored.set(resultKey, seal(Buffer.from('ticket')));
  const job = await prisma.computerJob.create({ data: { botId: otherBrick.id, personId: leaver.id, title: `Book a flight for ${name}`, status: 'done', brief: `my email is ${email}`, endedAt: new Date(), endClosedAt: new Date() } });
  await prisma.computerJobStep.create({ data: { jobId: job.id, seq: 1, label: `typed ${email}` } });
  await prisma.ownedResult.create({ data: { ownerId: leaver.id, sourceKind: 'computer_job', sourceId: job.id, makerBotId: otherBrick.id, makerName: 'Omar Brick', name: 'ticket.pdf', contentType: 'application/pdf', sizeBytes: 6, sha256: 'x'.repeat(64), storageKey: resultKey } });

  await prisma.botsAiProvider.create({ data: { providerId: `key-${tag}`, name: 'My key', type: 'openai', enabled: true, ownerId: leaver.id, apiKeyEncrypted: 'very-secret-key' } });
  await prisma.meterEvent.create({ data: { eventId: `e-${tag}`, kind: 'model_call', pool: 'chat', occurredAt: new Date(), personKey: `person:${leaver.id}`, personId: leaver.id, payerKind: 'person', quantity: BigInt(1), unit: 'tokens', basis: 'estimated' } });

  return { tag, email, chat, name, leaver, other, solo, theirs, brick, otherBrick, roomBot, ban, fileKey, resultKey };
}

run('a person’s data file and account deletion', () => {
  const realFetch = global.fetch;
  beforeAll(() => {
    useAccountStore(memory);
    process.env.ENCRYPTION_KEY ||= 'a'.repeat(64);
    process.env.POSTHOG_PERSONAL_API_KEY = 'test-key';
    process.env.POSTHOG_PROJECT_ID = '1';
    process.env.PLAY_URL = 'https://play.test';
    process.env.ADMIN_API_TOKEN = 'admin-token';
    // PostHog accepts; the game has closed the chat account, and they sent two messages over two pages and one file
    global.fetch = jest.fn(async (url: URL | string, init?: RequestInit) => {
      if (String(url).endsWith('/chat-account/file')) return new Response('a cat');
      if (!String(url).endsWith('/chat-account')) return new Response('{}', { status: 202 });
      const asked = JSON.parse(String(init?.body)) as { action: string; cursor?: unknown };
      const message = (text: string) => ({ id: '!a:chat.test', name: 'Team', messages: [{ at: '2026-01-01T00:00:00.000Z', kind: 'message', text }] });
      if (asked.action === 'messages') return Response.json({ state: 'done', chats: [message(asked.cursor ? 'second' : 'first')], ...(asked.cursor ? {} : { next: { room: '!a:chat.test', from: 't2' } }) });
      if (asked.action === 'files') return Response.json({ state: 'done', files: [{ id: 'abc', name: '../cat.png', size: 5 }] });
      return Response.json({ state: 'done' });
    }) as unknown as typeof fetch;
  });
  beforeEach(() => files.clear());
  const startedAt = new Date();
  afterAll(async () => {
    useAccountStore(null);
    global.fetch = realFetch;
    // Files asked for here are never confirmed, and enough of them would fill the batch a later suite reads
    await prisma.botFileRemoval.deleteMany({ where: { createdAt: { gte: new Date(startedAt.getTime() - 60_000) } } });
    await prisma.$disconnect();
  });

  it('says of friends and Blocks only what the app shows its owner', async () => {
    const s = await seed();
    const more = async (n: string) => (await prisma.user.create({ data: { uuid: `${n}-${s.tag}`, email: `${n}-${s.tag}@example.com`, name: `${n} ${s.tag}` } })).id;
    const [blockedMe, saidNotNow, iBlocked, held, lifted] = [await more('blockedme'), await more('notnow'), await more('iblocked'), await more('held'), await more('lifted')];
    const me = s.leaver.id;
    await prisma.friendship.create({ data: { ...orderedPair(me, blockedMe), status: 'blocked', requestedById: blockedMe } });
    await prisma.friendship.create({ data: { ...orderedPair(me, saidNotNow), status: 'ignored', requestedById: me } });
    await prisma.playerBlock.create({ data: { blockerId: me, blockedId: iBlocked } });
    await prisma.playerBlock.create({ data: { blockerId: blockedMe, blockedId: me } });
    await prisma.playerBlock.create({ data: { blockerId: me, blockedId: lifted, kind: 'requests_lifted' } });
    await prisma.heldFriendRequest.create({ data: { fromId: me, toId: held, reason: 'hello' } });
    await prisma.heldFriendRequest.create({ data: { fromId: blockedMe, toId: me, reason: 'never delivered' } });

    const tables = await personRows((await personOf(me))!);
    const rows = tables.Friendship.map((row) => [row.user1Id === me ? row.user2Id : row.user1Id, row.status, row.requestedById === me]);
    expect(rows).toEqual(expect.arrayContaining([[saidNotNow, 'pending', true], [held, 'pending', true]]));
    expect(rows.map(([other]) => other)).not.toContain(blockedMe);
    expect(tables.PlayerBlock.map((row) => [row.blockerId, row.blockedId])).toEqual([[me, iBlocked]]);
    expect(tables.HeldFriendRequest).toBeUndefined();
    // A held request has the same columns as any sent one, so nothing sets it apart
    const columns = (other: string) => Object.keys(tables.Friendship.find((row) => row.user1Id === other || row.user2Id === other)!).sort();
    expect(columns(held)).toEqual(columns(saidNotNow));
    expect(JSON.stringify(tables, (_key, value) => (typeof value === 'bigint' ? value.toString() : value))).not.toContain('never delivered');
  });

  it('says nothing of who blocked first, and tells a held request apart neither by its place nor from one file to the next', async () => {
    const s = await seed();
    const me = s.leaver.id;
    const more = async (n: string) => (await prisma.user.create({ data: { uuid: `${n}-${s.tag}`, email: `${n}-${s.tag}@example.com`, name: `${n} ${s.tag}` } })).id;
    const [first, second, third, theyDidFirst, iDidFirst] = [await more('first'), await more('second'), await more('third'), await more('theydid'), await more('idid')];
    const day = (n: number) => new Date(Date.UTC(2020, 0, n));
    await prisma.friendship.create({ data: { ...orderedPair(me, third), status: 'pending', requestedById: me, createdAt: day(3) } });
    await prisma.heldFriendRequest.create({ data: { fromId: me, toId: second, createdAt: day(2) } });
    await prisma.friendship.create({ data: { ...orderedPair(me, first), status: 'pending', requestedById: me, createdAt: day(1) } });
    await prisma.friendship.create({ data: { ...orderedPair(me, iDidFirst), status: 'blocked', requestedById: me, createdAt: day(4) } });
    await prisma.friendship.create({ data: { ...orderedPair(me, theyDidFirst), status: 'blocked', requestedById: theyDidFirst, createdAt: day(4) } });
    await prisma.playerBlock.create({ data: { blockerId: me, blockedId: theyDidFirst, kind: 'person', createdAt: day(5) } });

    const person = (await personOf(me))!;
    const { Friendship: rows, PlayerBlock: blocks } = await personRows(person);
    const early = rows.filter((row) => (row.createdAt as Date) < day(6));
    expect(early.map((row) => [row.user1Id === me ? row.user2Id : row.user1Id, row.status, row.requestedById === me])).toEqual([
      [first, 'pending', true],
      [second, 'pending', true],
      [third, 'pending', true],
      [iDidFirst, 'blocked', true],
      [theyDidFirst, 'blocked', true],
    ]);
    expect(new Set(early.map((row) => Object.keys(row).sort().join())).size).toBe(1);
    expect(blocks).toBeUndefined();
    // Made again, with nothing changed, it says the same
    expect((await personRows(person)).Friendship).toEqual(rows);
  });

  it('puts everything of theirs in the file, and no key, other person’s email or report about them', async () => {
    const s = await seed();
    await requestFile(s.leaver.id);
    expect((await fileState(s.leaver.id)).status).toBe('making');
    expect(await makeFile(s.leaver.id)).toBe('ready');
    const opened = await openFile(s.leaver.id);
    const chunks: Buffer[] = [];
    for await (const chunk of opened!.body) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).length).toBe(opened!.bytes);
    const entries = unzip(Buffer.concat(chunks));
    const text = entries.get('data.json')!.toString();
    const data = JSON.parse(text) as { tables: Record<string, Record<string, unknown>[]>; people: Record<string, string> };

    for (const table of ['User', 'BotsConversation', 'BotsMemory', 'BotFile', 'Artifact', 'ArtifactVersion', 'VisitCard', 'UserPreference', 'PushDevice', 'Follow', 'Friendship', 'Favorite', 'WorldMember', 'RoomAccess', 'Report', 'Ban', 'NearbySharedItem', 'OwnedResult', 'ComputerJob', 'ComputerJobStep', 'BotsAiProvider', 'MeterEvent', 'Universe']) {
      expect([table, data.tables[table]?.length ?? 0]).not.toEqual([table, 0]);
    }
    expect(data.people[s.other.id]).toBe(`Omar ${s.tag}`);
    expect(data.tables.Report).toHaveLength(1);
    expect(data.tables.Report[0].comment).toBe('Rude');
    expect(text).not.toContain(`other-${s.tag}@example.com`);
    expect(text).not.toContain('very-secret-key');
    expect(text).not.toContain('secret-p256dh');
    expect(text).not.toContain('secret-auth');
    expect([...entries.keys()].filter((name) => name.startsWith('files/artifacts/'))).toHaveLength(1);
    expect(entries.get([...entries.keys()].find((name) => name.startsWith('files/results/'))!)!.toString()).toBe('ticket');
    const chats = JSON.parse(entries.get('chats.json')!.toString()) as { chat: string; messages: { text: string }[] }[];
    expect(chats.map((chat) => [chat.chat, chat.messages.map((message) => message.text)])).toEqual([['Team', ['first', 'second']]]);
    const sentFile = [...entries.keys()].find((name) => name.startsWith('files/chats/'))!;
    expect(sentFile.split('/')).toHaveLength(3);
    expect(entries.get(sentFile)!.toString()).toBe('a cat');
    // Brick files known to be theirs come along (as for removing them: what they sent in a direct chat needs no mark), asked of
    // the game by where they are kept; a row that proves nothing does not
    const kept = [...entries.keys()].filter((name) => name.startsWith('files/bricks/'));
    expect(kept.map((name) => name.replace(/^files\/bricks\/\d+-/, '')).sort()).toEqual(['cat.png', 'plan.pdf', 'tree.png']);
    const stored = (global.fetch as unknown as jest.Mock).mock.calls
      .filter(([url]) => String(url).endsWith('/chat-account/file'))
      .map(([, init]) => (JSON.parse(String((init as RequestInit).body)) as { stored?: { bucket: string; fileId: string } }).stored)
      .filter(Boolean);
    expect(stored).toEqual(expect.arrayContaining([{ bucket: 'chat', fileId: `tree-${s.tag}` }, { bucket: 'chat', fileId: `plan-${s.tag}` }]));
  });

  it('takes their deleted files, their gallery and their place in a team with the account', async () => {
    const s = await seed();
    const row = (name: string) => prisma.botFile.findFirstOrThrow({ where: { botId: s.roomBot.id, name } });
    const [mine, theirs] = [await row('cat.png'), await row('dog.png')];
    expect(await deleteSentFile(s.roomBot.id, s.leaver.id, mine.id)).toBe(true);
    // Somebody else's deleted file, which they were there for
    expect(await deleteSentFile(s.roomBot.id, s.other.id, theirs.id)).toBe(true);
    const handle = `lina-${s.tag}`;
    await prisma.discoverMaker.create({ data: { userId: s.leaver.id, handle, name: s.name, enabled: true } });
    const shelf = await prisma.discoverCollection.create({ data: { ownerId: s.leaver.id, title: 'Staff shelf', curated: true } });
    const own = await prisma.discoverCollection.create({ data: { ownerId: s.leaver.id, title: 'Mine' } });
    await prisma.brickMember.create({ data: { botId: s.otherBrick.id, userId: s.leaver.id, part: 'uses', state: 'joined', invitedById: s.other.id, joinedAt: new Date() } });

    await requestFile(s.leaver.id);
    expect(await makeFile(s.leaver.id)).toBe('ready');
    const chunks: Buffer[] = [];
    for await (const chunk of (await openFile(s.leaver.id))!.body) chunks.push(Buffer.from(chunk));
    const entries = unzip(Buffer.concat(chunks));
    expect([...entries.keys()].filter((name) => name.startsWith('files/bricks/') && name.endsWith('cat.png'))).toHaveLength(1);
    const { tables } = JSON.parse(entries.get('data.json')!.toString()) as { tables: Record<string, Record<string, unknown>[]> };
    expect(tables.DriveTrash).toMatchObject([{ name: 'cat.png' }]);
    expect(tables.DriveTrash[0]).not.toHaveProperty('row');
    expect(tables.BrickMember[0]).not.toHaveProperty('invitedById');

    await requestDeletion(s.leaver.id, 'keep');
    expect(await eraseAccount(s.leaver.id, new Date(Date.now() + 30 * 24 * 60 * 60 * 1000))).toBe('erased');
    expect(await prisma.driveTrash.count({ where: { ownerId: s.leaver.id } })).toBe(0);
    expect(await prisma.botFileRemoval.count({ where: { fileId: mine.fileId! } })).toBe(1);
    const kept = await prisma.driveTrash.findUniqueOrThrow({ where: { id: theirs.id } });
    expect((kept.row as { seenBy: string[] }).seenBy).toEqual([s.other.uuid]);
    expect(await prisma.discoverMaker.findUnique({ where: { userId: s.leaver.id } })).toBeNull();
    // Their gallery name stays taken, under nobody's id; a shelf made for Universe stays without theirs
    expect((await prisma.discoverHandleReservation.findUniqueOrThrow({ where: { handle } })).userId).toMatch(/^erased-/);
    expect((await prisma.discoverCollection.findUniqueOrThrow({ where: { id: shelf.id } })).ownerId).toMatch(/^erased-/);
    expect(await prisma.discoverCollection.findUnique({ where: { id: own.id } })).toBeNull();
    expect(await prisma.brickMember.count({ where: { userId: s.leaver.id } })).toBe(0);
  });

  it('says so in the file when the game left out a chat account that may be theirs', async () => {
    const s = await seed();
    const answering = global.fetch;
    global.fetch = jest.fn(async (url: URL | string, init?: RequestInit) => {
      if (!String(url).endsWith('/chat-account')) return new Response('a cat');
      const { action } = JSON.parse(String(init?.body)) as { action: string };
      return Response.json(action === 'messages' ? { state: 'done', chats: [], partial: true } : { state: 'done', files: [] });
    }) as unknown as typeof fetch;
    try {
      await requestFile(s.leaver.id);
      expect(await makeFile(s.leaver.id)).toBe('ready');
      const chunks: Buffer[] = [];
      for await (const chunk of (await openFile(s.leaver.id))!.body) chunks.push(Buffer.from(chunk));
      const entries = unzip(Buffer.concat(chunks));
      expect(entries.has('chats.json')).toBe(true);
      expect(entries.get('about.txt')!.toString()).toContain('Some of your chats could not be checked as yours');
    } finally {
      global.fetch = answering;
    }
  });

  it('waits rather than hand over a file without the chats, and says so when the chat account is not theirs', async () => {
    const s = await seed();
    const answering = global.fetch;
    const answer = (status: number) => (global.fetch = jest.fn(async () => new Response('{}', { status })) as unknown as typeof fetch);
    try {
      await requestFile(s.leaver.id);
      answer(502);
      expect(await makeFile(s.leaver.id)).toBe('failed');
      expect((await fileState(s.leaver.id)).status).toBe('making');
      answer(409);
      expect(await makeFile(s.leaver.id, new Date(Date.now() + 3_600_000))).toBe('ready');
      const opened = await openFile(s.leaver.id);
      const chunks: Buffer[] = [];
      for await (const chunk of opened!.body) chunks.push(Buffer.from(chunk));
      const entries = unzip(Buffer.concat(chunks));
      expect(entries.has('chats.json')).toBe(false);
      expect(entries.get('about.txt')!.toString()).toContain('could not be checked as yours');
    } finally {
      global.fetch = answering;
    }
  });

  it('can read, delete and rewrite every table the list names', async () => {
    const nobody = randomUUID();
    const person = { userId: nobody, uuid: `sub-${nobody}`, email: `${nobody}@example.com`, matrixChatId: `@${nobody}:chat.test`, refs: [nobody, `sub-${nobody}`], keys: [`person:${nobody}`], token: `erased-${nobody.slice(0, 32)}` };
    // Nobody has rows, so nothing changes; a column or a value the database would not take still throws
    for (const [model, entry] of Object.entries(ACCOUNT_DATA)) {
      const table = (prisma as unknown as Record<string, Record<'findMany' | 'updateMany' | 'deleteMany', (args: object) => Promise<unknown>>>)[model[0].toLowerCase() + model.slice(1)];
      for (const part of entry.parts ?? []) {
        await table.findMany({ where: part.mine(person), take: 1 });
        if (part.erase === 'delete') await table.deleteMany({ where: part.mine(person) });
        else if (typeof part.erase === 'function') await table.updateMany({ where: part.mine(person), data: part.erase(person) });
      }
    }
  });

  it('refuses while others use something of theirs', async () => {
    const s = await seed();
    await prisma.worldMember.create({ data: { userId: s.other.id, worldId: s.solo.world.id } });
    expect(await sharedThings(s.leaver.id)).toEqual([{ id: s.solo.universe.id, kind: 'universe', name: s.solo.universe.name, people: 1 }]);
    expect(await requestDeletion(s.leaver.id, 'erase')).toMatchObject({ ok: false });
    expect(await prisma.accountDeletion.findUnique({ where: { userId: s.leaver.id } })).toBeNull();
  });

  it('keeps an administrator’s account until its email is off the list', async () => {
    const s = await seed();
    const before = process.env.SUPER_ADMINS;
    process.env.SUPER_ADMINS = s.email.toUpperCase();
    try {
      const { sessionId } = await sessionStore.createSession({ userId: s.leaver.id, uuid: s.leaver.uuid, email: s.email, name: null, tags: [] });
      const answer = await askToLeave(new NextRequest('http://localhost:3333/api/me/account/deletion', { method: 'POST', headers: { authorization: `Bearer ${sessionId}` }, body: JSON.stringify({ proof: 'p', messages: 'keep' }) }));
      expect(answer.status).toBe(409);
      expect((await answer.json()).code).toBe('administrator');
      expect(await prisma.accountDeletion.count({ where: { userId: s.leaver.id } })).toBe(0);
    } finally {
      if (before === undefined) delete process.env.SUPER_ADMINS;
      else process.env.SUPER_ADMINS = before;
    }
  });

  it('looks at the administrator list again on the day: an address listed during the wait keeps its account', async () => {
    const s = await seed();
    await requestDeletion(s.leaver.id, 'erase', new Date(Date.now() - 40 * 24 * 60 * 60 * 1000));
    const before = process.env.SUPER_ADMINS;
    process.env.SUPER_ADMINS = s.email;
    try {
      expect(await eraseAccount(s.leaver.id)).toBe('held');
      expect(await prisma.user.count({ where: { id: s.leaver.id } })).toBe(1);
      expect((await prisma.accountDeletion.findUniqueOrThrow({ where: { userId: s.leaver.id } })).lastError).toMatch(/^administrator/);
      expect(await (await myAccount(await signedIn(s.leaver, '/api/me/account'))).json()).toMatchObject({ held: true, heldBy: 'administrator' });
    } finally {
      if (before === undefined) delete process.env.SUPER_ADMINS;
      else process.env.SUPER_ADMINS = before;
    }
    await prisma.accountDeletion.delete({ where: { userId: s.leaver.id } });
  });

  it('switches their things off while they wait, and back on with "Keep my account"', async () => {
    const s = await seed();
    const asked = await requestDeletion(s.leaver.id, 'keep');
    expect(asked.ok).toBe(true);
    expect((await prisma.bot.findUniqueOrThrow({ where: { id: s.brick.id } })).enabled).toBe(false);
    expect((await prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId: `key-${s.tag}` } })).enabled).toBe(false);
    expect(await eraseAccount(s.leaver.id)).toBe('skipped');
    expect(await keepAccount(s.leaver.id)).toBe(true);
    expect((await prisma.bot.findUniqueOrThrow({ where: { id: s.brick.id } })).enabled).toBe(true);
    expect((await prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId: `key-${s.tag}` } })).enabled).toBe(true);
  });

  it('holds an erasure when somebody joined something of theirs during the wait', async () => {
    const s = await seed();
    await requestDeletion(s.leaver.id, 'erase', new Date(Date.now() - 40 * 24 * 60 * 60 * 1000));
    await prisma.worldMember.create({ data: { userId: s.other.id, worldId: s.solo.world.id } });
    expect(await eraseAccount(s.leaver.id)).toBe('held');
    expect(await prisma.universe.findUnique({ where: { id: s.solo.universe.id } })).not.toBeNull();
    expect(await keepAccount(s.leaver.id)).toBe(true);
  });

  it('erases every trace of them, leaves other people’s things, and keeps a ban', async () => {
    const s = await seed();
    // A row set aside when another account took over their address, a Forget kept under a second one, and another account's own set-aside row
    const apart = `apart-${'a'.repeat(32)}-${s.leaver.id}`;
    const theirApart = `apart-${'a'.repeat(32)}-${s.other.id}`;
    await prisma.botsMemory.create({ data: { botId: s.roomBot.id, userUuid: apart, userId: s.leaver.id, memories: { facts: ['set aside'] } } });
    await prisma.botMemoryItemForget.create({ data: { botId: s.otherBrick.id, userUuid: `${apart}-12`, itemKey: 'b'.repeat(32), kind: 'fact' } });
    await prisma.botsMemory.create({ data: { botId: s.otherBrick.id, userUuid: theirApart, userId: s.other.id, memories: { facts: ['not theirs'] } } });
    await requestFile(s.leaver.id);
    await makeFile(s.leaver.id);
    await requestDeletion(s.leaver.id, 'erase', new Date(Date.now() - 40 * 24 * 60 * 60 * 1000));
    const outcome = await eraseAccount(s.leaver.id);
    expect([outcome, (await prisma.accountDeletion.findUnique({ where: { userId: s.leaver.id } }))?.lastError ?? null]).toEqual(['erased', null]);
    await runCleanups();

    const needles = [s.leaver.id, s.leaver.uuid, s.email, s.email.replace('@', '_'), storedPlayerId(s.email), s.name];
    // The one thing left is the mark that stops a bot server saving their memory back; the bot server removes it
    expect(await mentions(needles)).toEqual(['bot_memory_forgets.user_uuid']);

    expect(await prisma.user.findUnique({ where: { id: s.leaver.id } })).toBeNull();
    expect(await prisma.universe.findUnique({ where: { id: s.solo.universe.id } })).toBeNull();
    expect(await prisma.bot.findUnique({ where: { id: s.brick.id } })).toBeNull();
    expect(stored.has(s.fileKey)).toBe(false);
    expect(stored.has(s.resultKey)).toBe(false);
    expect(files.size).toBe(0);
    // Other people's things stay
    expect(await prisma.botsMemory.count({ where: { botId: s.roomBot.id, userId: s.other.id } })).toBe(1);
    expect(await prisma.botsMemory.count({ where: { botId: s.otherBrick.id, userUuid: theirApart } })).toBe(1);
    expect(await prisma.botFile.count({ where: { botId: s.roomBot.id } })).toBe(1);
    expect(await prisma.nearbySharedItem.count({ where: { userId: s.other.id } })).toBe(1);
    expect(await prisma.report.count({ where: { worldId: s.theirs.world.id } })).toBe(2);
    expect(await prisma.computerJob.count({ where: { botId: s.otherBrick.id, title: 'A task' } })).toBe(1);
    // The ban is kept under a one-way code, and is theirs again if the same sign-in returns
    expect(await prisma.ban.findUniqueOrThrow({ where: { id: s.ban.id } })).toMatchObject({ userId: null, signInCode: signInCode(s.leaver.uuid) });
    const back = await prisma.user.create({ data: { uuid: s.leaver.uuid, email: s.email, isGuest: false } });
    await claimBans(back);
    expect((await prisma.ban.findUniqueOrThrow({ where: { id: s.ban.id } })).userId).toBe(back.id);

    expect(erasedList.get(accountCode(s.leaver.id))).toMatchObject({ messages: 'erase' });
    expect(await prisma.accountCleanup.count({ where: { code: accountCode(s.leaver.id) } })).toBe(0);
  });

  // A row kept as history or set apart (#505) is under an id made from an address, sometimes one they no longer have
  const historyOf = (email: string) => storedPlayerId(email).replace('unverified-', 'earlier-');
  const memoryRow = (botId: string, userUuid: string, userId: string) => prisma.botsMemory.create({ data: { botId, userUuid, userId, memories: { facts: ['old'] } } });
  const forgottenThing = (botId: string, userUuid: string) => prisma.botMemoryItemForget.create({ data: { botId, userUuid, itemKey: 'c'.repeat(32), kind: 'fact', droppedAt: new Date() } });

  it('leaves nothing under the ids of history: numbered ones, and ones from an address they had before', async () => {
    const s = await seed();
    const history = historyOf(s.email);
    const older = historyOf(`before-${s.tag}@example.com`);
    for (const id of [history, `${history}-77`, older]) {
      await memoryRow(s.otherBrick.id, id, s.leaver.id);
      await forgottenThing(s.otherBrick.id, id);
    }
    // Only the mark is left of this one
    await forgottenThing(s.otherBrick.id, `${history}-88`);
    await requestDeletion(s.leaver.id, 'erase', longAgo());
    expect(await eraseAccount(s.leaver.id)).toBe('erased');
    const under = { OR: [{ userUuid: { startsWith: history } }, { userUuid: { startsWith: older } }] };
    expect(await prisma.botsMemory.count({ where: under })).toBe(0);
    expect(await prisma.botMemoryItemForget.count({ where: under })).toBe(0);
  });

  it('leaves what is under an address’s history to the account that has the address now', async () => {
    const s = await seed();
    const address = `passed-on-${s.tag}@example.com`;
    const older = historyOf(address);
    // Theirs once: the row that names them goes with them
    await memoryRow(s.otherBrick.id, older, s.leaver.id);
    await memoryRow(s.otherBrick.id, storedPlayerId(address), s.other.id);
    await forgottenThing(s.otherBrick.id, older);
    await requestDeletion(s.leaver.id, 'erase', longAgo());
    expect(await eraseAccount(s.leaver.id)).toBe('erased');
    expect(await prisma.botsMemory.count({ where: { botId: s.otherBrick.id, userId: s.leaver.id } })).toBe(0);
    expect(await prisma.botsMemory.count({ where: { botId: s.otherBrick.id, userUuid: storedPlayerId(address), userId: s.other.id } })).toBe(1);
    expect(await prisma.botMemoryItemForget.count({ where: { botId: s.otherBrick.id, userUuid: older } })).toBe(1);
  });

  it('tells bot servers to drop them under every id they may be held by, and never the id of a row set aside', async () => {
    const s = await seed();
    const saved = storedPlayerId(s.email);
    const bot = await prisma.bot.create({ data: { roomId: s.theirs.room.id, name: 'Only history', createdById: s.other.id } });
    await memoryRow(bot.id, historyOf(s.email), s.leaver.id);
    await memoryRow(bot.id, `apart-${'a'.repeat(32)}-${s.leaver.id}`, s.leaver.id);
    await requestDeletion(s.leaver.id, 'erase', longAgo());
    expect(await eraseAccount(s.leaver.id)).toBe('erased');
    const told = (await prisma.botMemoryForget.findMany({ where: { botId: bot.id }, select: { userUuid: true } })).map((row) => row.userUuid as string);
    expect(told).toEqual(expect.arrayContaining([s.leaver.uuid, saved]));
    expect(told.filter((id) => /^(earlier|apart)-/.test(id))).toEqual([]);
    // What stays until a bot server reports it holds no address, and each name once
    expect(told.filter((id) => id.includes('@'))).toEqual([]);
    expect(told.length).toBe(new Set(told).size);
  });

  it('leaves their address in no table, also where their sign-in id is the address and a Brick that is off was told to forget them', async () => {
    const s = await seed();
    const chat = `@${s.email.replace('@', '_')}:chat.test`;
    await prisma.user.update({ where: { id: s.leaver.id }, data: { uuid: s.email, matrixChatId: chat } });
    const off = await prisma.bot.create({ data: { roomId: s.theirs.room.id, name: 'Off', createdById: s.other.id, enabled: false } });
    // What "Forget everything" left there, while the Brick never asked
    await prisma.botMemoryForget.createMany({ data: [s.email, chat, s.leaver.id].map((userUuid) => ({ botId: off.id, userUuid })) });
    await requestDeletion(s.leaver.id, 'erase', longAgo());
    expect(await eraseAccount(s.leaver.id)).toBe('erased');
    // What has to be asked of other services is kept until they confirm it
    await runCleanups();
    expect(await mentions([s.email, chat])).toEqual([]);
    expect((await prisma.botMemoryForget.findMany({ where: { botId: off.id }, select: { userUuid: true } })).map((row) => row.userUuid)).toEqual([storedPlayerId(s.email)]);
  });

  it('asks no bot server to forget the id a Brick keeps another account’s memory under', async () => {
    const s = await seed();
    const saved = storedPlayerId(s.email);
    // The address was the other account's for a while: what the Brick keeps under it is theirs
    await prisma.botsMemory.create({ data: { botId: s.roomBot.id, userUuid: saved, userId: s.other.id, memories: { facts: ['likes jazz'] } } });
    await requestDeletion(s.leaver.id, 'erase', longAgo());
    expect(await eraseAccount(s.leaver.id)).toBe('erased');
    const told = async (botId: string) => (await prisma.botMemoryForget.findMany({ where: { botId }, select: { userUuid: true } })).map((row) => row.userUuid);
    expect(await told(s.roomBot.id)).toContain(s.leaver.uuid);
    expect(await told(s.roomBot.id)).not.toContain(saved);
    expect(await told(s.otherBrick.id)).toContain(saved);
    expect(await prisma.botsMemory.count({ where: { botId: s.roomBot.id, userUuid: saved, userId: s.other.id } })).toBe(1);
  });

  it('leaves a visit that names another account, though it carries the address they have now', async () => {
    const s = await seed();
    const room = s.theirs.room;
    const visit = { userEmail: s.email, ipAddress: '10.0.0.9', universeId: s.theirs.universe.id, worldId: s.theirs.world.id, roomId: room.id, universeSlug: 'u', worldSlug: 'w', roomSlug: 'r', playUri: 'https://play.test/@/u/w/r' };
    const theirs = await prisma.roomAccess.create({ data: { ...visit, userId: s.other.id, userUuid: s.email } });
    const unowned = await prisma.roomAccess.create({ data: { ...visit, userUuid: null } });
    await requestDeletion(s.leaver.id, 'erase', longAgo());
    expect(await eraseAccount(s.leaver.id)).toBe('erased');
    expect(await prisma.roomAccess.findUnique({ where: { id: theirs.id } })).not.toBeNull();
    expect(await prisma.roomAccess.findUnique({ where: { id: unowned.id } })).toBeNull();
  });

  it('notes the erasure outside the database before anything goes, with the moment it began', async () => {
    const s = await seed();
    await requestDeletion(s.leaver.id, 'erase', longAgo());
    const began = new Date(Date.now() - 60_000);
    const note = jest.spyOn(memory, 'noteErased').mockRejectedValueOnce(new Error('storage down'));
    expect(await eraseAccount(s.leaver.id, began)).toBe('failed');
    // Nothing went: the note comes first
    expect(await prisma.accountCleanup.count({ where: { code: accountCode(s.leaver.id), kind: 'posthog' } })).toBe(0);
    expect(await prisma.bot.count({ where: { id: s.brick.id, goneAt: null } })).toBe(1);
    note.mockRestore();
    expect(await eraseAccount(s.leaver.id, new Date(began.getTime() + 25 * 60 * 60 * 1000))).toBe('erased');
    expect(erasedList.get(accountCode(s.leaver.id))).toEqual({ messages: 'erase', cutoff: began.getTime() });
    expect((await prisma.erasedAccount.findUniqueOrThrow({ where: { code: accountCode(s.leaver.id) } })).erasedAt).toEqual(began);
  });

  it('asks the chat server, after a restored backup, only about what was made before the first erasure', async () => {
    const s = await seed();
    const cutoff = Date.now() - 5 * 24 * 60 * 60 * 1000;
    erasedList.set(accountCode(s.leaver.id), { messages: 'erase', cutoff });
    await reapplyErasures();
    expect(await eraseAccount(s.leaver.id, new Date(Date.now() + 1000))).toBe('erased');
    const chat = await prisma.accountCleanup.findFirstOrThrow({ where: { code: accountCode(s.leaver.id), kind: 'chat-account' } });
    expect((chat.payload as { createdBefore: number }).createdBefore).toBe(cutoff);
  });

  it('does not let a join slip in while the account is being erased', async () => {
    const s = await seed();
    const solo = await prisma.universe.findFirstOrThrow({ where: { id: s.solo.universe.id } });
    await requestDeletion(s.leaver.id, 'erase', longAgo());
    await prisma.accountDeletion.update({ where: { userId: s.leaver.id }, data: { status: 'erasing' } });
    await expect(prisma.$transaction((tx) => joinUniverse(tx, { universeId: solo.id, userId: s.other.id, worlds: { allWorlds: true, worldIds: [] }, roles: [] }))).rejects.toThrow('being deleted');
    expect(await prisma.universeMember.count({ where: { universeId: solo.id, userId: s.other.id } })).toBe(0);
  });

  it('counts a join that was on its way when the erasure looked, and lets the owner’s own row be written meanwhile', async () => {
    const s = await seed();
    await requestDeletion(s.leaver.id, 'erase', longAgo());
    let erasing: Promise<string> | undefined;
    await prisma.$transaction(async (tx) => {
      await joinUniverse(tx, { universeId: s.solo.universe.id, userId: s.other.id, worlds: { allWorlds: true, worldIds: [] }, roles: [] });
      await prisma.user.update({ where: { id: s.leaver.id }, data: { lastIpAddress: '203.0.113.10' } });
      erasing = eraseAccount(s.leaver.id);
      await new Promise((resolve) => setTimeout(resolve, 300));
    }, { timeout: 4_000 });
    expect(await erasing).toBe('held');
    expect(await prisma.universeMember.count({ where: { universeId: s.solo.universe.id, userId: s.other.id } })).toBe(1);
    await prisma.accountDeletion.delete({ where: { userId: s.leaver.id } });
  });

  it('lets an erasure a backup caught half done go on with who the person was, and its first moment', async () => {
    const s = await seed();
    const cutoff = Date.now() - 5 * 24 * 60 * 60 * 1000;
    await requestDeletion(s.leaver.id, 'erase', longAgo());
    const { paused } = await prisma.accountDeletion.findUniqueOrThrow({ where: { userId: s.leaver.id } });
    const person = { userId: s.leaver.id, refs: ['a-guest-id-no-row-says-any-more'] };
    const soon = new Date(Date.now() + 60_000);
    await prisma.accountDeletion.update({ where: { userId: s.leaver.id }, data: { status: 'erasing', nextTryAt: soon, paused: { ...(paused as object), person, queued: true } } });
    erasedList.set(accountCode(s.leaver.id), { messages: 'erase', cutoff });
    await reapplyErasures();
    expect(await prisma.accountDeletion.findUniqueOrThrow({ where: { userId: s.leaver.id } })).toMatchObject({ status: 'erasing', nextTryAt: soon, paused: { person, queued: true, reapply: true, cutoff } });
    erasedList.delete(accountCode(s.leaver.id));
    await prisma.accountDeletion.delete({ where: { userId: s.leaver.id } });
  });

  it('keeps their words without their name when they chose to', async () => {
    const s = await seed();
    await requestDeletion(s.leaver.id, 'keep', new Date(Date.now() - 40 * 24 * 60 * 60 * 1000));
    expect(await eraseAccount(s.leaver.id)).toBe('erased');
    const kept = await prisma.nearbySharedItem.findFirstOrThrow({ where: { userId: s.other.id, itemKey: `k2-${s.tag}` } });
    expect(kept).toMatchObject({ senderChatId: null, senderName: 'Someone who left' });
  });

  it('erases an account again when an old backup brought it back', async () => {
    const s = await seed();
    erasedList.set(accountCode(s.leaver.id), { messages: 'erase', cutoff: Date.now() });
    expect((await reapplyErasures()).found).toBeGreaterThanOrEqual(1);
    expect(await keepAccount(s.leaver.id)).toBe(false);
    expect(await eraseAccount(s.leaver.id, new Date(Date.now() + 1000))).toBe('erased');
    expect(await prisma.user.findUnique({ where: { id: s.leaver.id } })).toBeNull();
  });

  const removed = async (tag: string) =>
    (await prisma.botFileRemoval.findMany({ where: { fileId: { endsWith: tag } }, select: { fileId: true } })).map((row) => row.fileId.split('-')[0]).sort();
  const longAgo = () => new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  const signedIn = async (user: { id: string; uuid: string; email: string | null }, path: string) => {
    const { sessionId } = await sessionStore.createSession({ userId: user.id, uuid: user.uuid, email: user.email, name: null, tags: [] });
    return new NextRequest(`http://localhost:3333${path}`, { headers: { authorization: `Bearer ${sessionId}` } });
  };

  it('takes a file kept as a link like any other, and not one somebody else’s row opens', async () => {
    const s = await seed();
    const [alone, both] = [`${randomUUID()}.png`, `${randomUUID()}.png`];
    // A link is the uploader's only when it starts at its address
    const uploader = process.env.UPLOADER_URL;
    process.env.UPLOADER_URL = 'https://cdn.test';
    const linked = (number: number, owner: { id: string; uuid: string }, fileId: string) =>
      prisma.botFile.create({ data: { botId: s.roomBot.id, number, ownerId: owner.id, personRef: owner.uuid, source: 'person', kind: 'image', name: 'a.png', chatKind: 'dm', chatRef: 'c', url: `https://cdn.test/refs/${fileId}?v=1` } });
    await linked(11, s.leaver, alone);
    await linked(12, s.leaver, both);
    await linked(13, s.other, both);
    await requestDeletion(s.leaver.id, 'keep', longAgo());
    expect(await eraseAccount(s.leaver.id)).toBe('erased');
    expect(await prisma.botFileRemoval.findMany({ where: { fileId: { in: [alone, both] } }, select: { bucket: true, fileId: true } })).toEqual([{ bucket: 'link', fileId: alone }]);
    if (uploader === undefined) delete process.env.UPLOADER_URL;
    else process.env.UPLOADER_URL = uploader;
  });

  it('takes the same files from their own Brick and from a bot in their own universe, which go with the account', async () => {
    for (const [messages, gone] of [['keep', ['made', 'own']], ['erase', ['made', 'own', 'shown']]] as const) {
      const s = await seed();
      const soloBot = await prisma.bot.findFirstOrThrow({ where: { roomId: s.solo.room.id } });
      let number = 20;
      for (const botId of [s.brick.id, soloBot.id]) {
        const where = botId === s.brick.id ? 'brick' : 'solo';
        const add = (name: string, source: string, chatKind: string) =>
          prisma.botFile.create({ data: { botId, number: ++number, ownerId: s.leaver.id, personRef: s.leaver.uuid, source, kind: 'image', name: `${name}.png`, chatKind, chatRef: 'c', bucket: 'chat', fileId: `${name}-${where}-${s.tag}`, uploadProven: true, seenBy: [s.leaver.uuid] } });
        await add('own', 'person', 'dm');
        await add('made', 'bot', 'dm');
        await add('shown', 'person', 'nearby');
      }
      await requestDeletion(s.leaver.id, messages, longAgo());
      expect(await eraseAccount(s.leaver.id)).toBe('erased');
      const listed = await prisma.botFileRemoval.findMany({ where: { OR: ['brick', 'solo'].map((where) => ({ fileId: { endsWith: `-${where}-${s.tag}` } })) }, select: { fileId: true } });
      expect([messages, listed.map((row) => row.fileId.split('-').slice(0, 2).join('-')).sort()]).toEqual([messages, gone.flatMap((name) => [`${name}-brick`, `${name}-solo`]).sort()]);
    }
  });

  it('takes private files always, and files others saw only when they chose erase', async () => {
    for (const [messages, gone] of [['keep', ['cat', 'plan']], ['erase', ['cat', 'plan', 'tree']]] as const) {
      const s = await seed();
      await requestDeletion(s.leaver.id, messages, longAgo());
      expect(await eraseAccount(s.leaver.id)).toBe('erased');
      expect([messages, await removed(s.tag)]).toEqual([messages, [...gone]]);
      // Only the other person's own file keeps its row
      expect(await prisma.botFile.count({ where: { botId: s.roomBot.id } })).toBe(1);
    }
  });

  it('takes a file another person’s row still names only once that row goes too, and only when they chose erase', async () => {
    for (const [messages, asked] of [['keep', 0], ['erase', 1]] as const) {
      const s = await seed();
      const fileId = `${randomUUID()}.png`;
      const row = (number: number, owner: { id: string; uuid: string }) =>
        prisma.botFile.create({ data: { botId: s.roomBot.id, number, ownerId: owner.id, personRef: owner.uuid, source: 'person', kind: 'image', name: 'a.png', chatKind: 'nearby', chatRef: 'c', bucket: 'chat', fileId, uploadProven: true } });
      await row(31, s.leaver);
      const theirs = await row(32, s.other);
      const handedOut = async () => (await pendingFileRemovals()).filter((removal) => removal.fileId === fileId).length;
      await requestDeletion(s.leaver.id, messages, longAgo());
      expect(await eraseAccount(s.leaver.id)).toBe('erased');
      expect([messages, await handedOut()]).toEqual([messages, 0]);
      await prisma.botFile.delete({ where: { id: theirs.id } });
      expect([messages, await handedOut()]).toEqual([messages, asked]);
      await prisma.botFileRemoval.deleteMany({ where: { fileId } });
    }
  });

  it('asks PostHog to erase them under every name it may have, in the region the events go to', async () => {
    const s = await seed();
    const calls = global.fetch as unknown as jest.Mock;
    calls.mockClear();
    await requestDeletion(s.leaver.id, 'erase', longAgo());
    await eraseAccount(s.leaver.id);
    await runCleanups();
    const asked = calls.mock.calls.filter(([url]) => String(url).includes('bulk_delete')).map(([url, init]) => ({ url: String(url), ids: JSON.parse((init as RequestInit).body as string).distinct_ids as string[] }));
    const mine = asked.find((call) => call.ids.includes(s.leaver.id))!;
    expect(mine.url.startsWith('https://eu.posthog.com/api/projects/1/')).toBe(true);
    expect(mine.ids).toEqual(expect.arrayContaining([s.email, s.leaver.uuid]));
  });

  it('closes the game and the shell to an account that is leaving, also to a session made before', async () => {
    const s = await seed();
    process.env.ADMIN_API_TOKEN = 'admin-token';
    (authenticateRequest as jest.Mock).mockResolvedValue({ isAuthenticated: true, identifier: s.leaver.uuid, email: s.email, name: s.name });
    const playUri = encodeURIComponent(`https://play.test/@/u-theirs-${s.tag}/w/r`);
    const enter = () => roomAccess(new NextRequest(`http://localhost:3333/api/room/access?userIdentifier=${s.leaver.uuid}&playUri=${playUri}&accessToken=t`, { headers: { authorization: 'Bearer admin-token' } }));
    // The seed bans them from that world, which is answered first
    await prisma.ban.delete({ where: { id: s.ban.id } });
    const before = await signedIn(s.leaver, '/api/admin/bootstrap');
    expect((await bootstrap(before)).status).toBe(200);
    await requestDeletion(s.leaver.id, 'keep');
    const refused = await (await enter()).json();
    expect(refused).toEqual({ status: 'error', type: 'redirect', urlToRedirect: expect.stringMatching(/\/admin\/you$/) });
    expect((await bootstrap(before)).status).toBe(401);
    // Signed in again: told the account is waiting, so the only thing shown is "Keep my account"
    const waiting = await bootstrap(await signedIn(s.leaver, '/api/admin/bootstrap'));
    expect(waiting.status).toBe(403);
    expect(await waiting.json()).toMatchObject({ leaving: { dueAt: expect.any(String) } });
    await keepAccount(s.leaver.id);
    expect((await (await enter()).json()).type).not.toBe('redirect');
    expect((await bootstrap(before)).status).toBe(401);
  });

  it('says why a held deletion waits, to the person and to an admin', async () => {
    const s = await seed();
    process.env.ADMIN_API_TOKEN = 'admin-token';
    erasedList.set(accountCode(s.leaver.id), { messages: 'erase', cutoff: Date.now() });
    await reapplyErasures();
    await prisma.worldMember.create({ data: { userId: s.other.id, worldId: s.solo.world.id } });
    expect(await eraseAccount(s.leaver.id, new Date(Date.now() + 1000))).toBe('held');
    const mine = await (await myAccount(await signedIn(s.leaver, '/api/me/account'))).json();
    expect(mine).toMatchObject({ held: true, heldBy: 'shared', blocked: [{ id: s.solo.universe.id, kind: 'universe' }] });
    const listed = await (await stuck(new NextRequest('http://localhost:3333/api/admin/account-deletions', { headers: { authorization: 'Bearer admin-token' } }))).json();
    expect(listed.deletions.find((row: { userId: string }) => row.userId === s.leaver.id)).toMatchObject({ reapply: true, inTheWay: [{ kind: 'universe', id: s.solo.universe.id, people: 1 }] });
    erasedList.delete(accountCode(s.leaver.id));
    await prisma.accountDeletion.delete({ where: { userId: s.leaver.id } });
  });

  it('lists the earlier data file to be removed when a new one is asked for', async () => {
    const s = await seed();
    await requestFile(s.leaver.id);
    await makeFile(s.leaver.id);
    const earlier = (await prisma.accountFile.findUniqueOrThrow({ where: { userId: s.leaver.id } })).storageKey!;
    await requestFile(s.leaver.id);
    expect(await prisma.accountFile.findUniqueOrThrow({ where: { userId: s.leaver.id } })).toMatchObject({ status: 'making', storageKey: null, bytes: null });
    expect(await prisma.artifactRetiredFile.count({ where: { key: earlier } })).toBe(1);
  });

  it('still finds room already taken for a step, and takes no new one', async () => {
    const s = await seed();
    const key = `step-${s.tag}`;
    await prisma.meterReservation.create({ data: { reservationKey: key, personKey: `person:${s.leaver.id}`, personId: s.leaver.id, amountMicros: BigInt(5), state: 'held', expiresAt: new Date(Date.now() + 60_000), terms: [] } });
    await requestDeletion(s.leaver.id, 'keep');
    expect(await reserveRoom({ key, personId: s.leaver.id, amountMicros: 5 })).toMatchObject({ ok: true, created: false });
    expect(await reserveRoom({ key: `new-${s.tag}`, personId: s.leaver.id, amountMicros: 5 })).toMatchObject({ ok: false });
    await keepAccount(s.leaver.id);
  });

  it('lets an admin end a held account’s shared Brick: hand it to someone joined, or delete it, also one with a computer', async () => {
    process.env.ADMIN_API_TOKEN = 'admin-token';
    const act = async (body: object) => {
      const response = await unstick(new NextRequest('http://localhost:3333/api/admin/account-deletions', { method: 'PATCH', headers: { authorization: 'Bearer admin-token', 'content-type': 'application/json' }, body: JSON.stringify(body) }));
      return [response.status, await response.json()] as const;
    };
    const heldWith = async (part: 'runs' | 'uses', computer: boolean) => {
      const s = await seed();
      await prisma.brickMember.create({ data: { botId: s.brick.id, userId: s.other.id, part, state: 'joined', joinedAt: new Date() } });
      if (computer) await prisma.brickComputer.create({ data: { botId: s.brick.id } });
      erasedList.set(accountCode(s.leaver.id), { messages: 'erase', cutoff: Date.now() });
      await reapplyErasures();
      erasedList.delete(accountCode(s.leaver.id));
      expect(await eraseAccount(s.leaver.id, new Date(Date.now() + 1000))).toBe('held');
      return s;
    };
    const erasedNext = async (id: string) => eraseAccount(id, new Date(Date.now() + 2 * 24 * 60 * 60 * 1000));

    const handed = await heldWith('runs', false);
    const ids = { userId: handed.leaver.id, brickId: handed.brick.id };
    expect((await act({ ...ids, brickId: handed.otherBrick.id, delete: true }))[0]).toBe(404);
    expect(await act({ ...ids, handTo: handed.other.uuid })).toEqual([200, { handedOn: true, asked: null }]);
    expect(await erasedNext(handed.leaver.id)).toBe('erased');
    expect((await prisma.bot.findUniqueOrThrow({ where: { id: handed.brick.id } })).ownerId).toBe(handed.other.id);

    const withComputer = await heldWith('runs', true);
    const mine = { userId: withComputer.leaver.id, brickId: withComputer.brick.id };
    expect(await act({ ...mine, handTo: withComputer.other.uuid })).toMatchObject([409, { code: 'has_computer' }]);
    expect(await act({ ...mine, delete: true })).toEqual([200, { deleted: true }]);
    expect(await erasedNext(withComputer.leaver.id)).toBe('erased');
    expect(await prisma.bot.findUnique({ where: { id: withComputer.brick.id } })).toBeNull();

    // Someone who only uses it is asked first, and nothing is erased until they answer
    const asked = await heldWith('uses', false);
    expect(await act({ userId: asked.leaver.id, brickId: asked.brick.id, handTo: asked.other.uuid })).toEqual([200, { handedOn: false, asked: `Omar ${asked.tag}` }]);
    expect(await erasedNext(asked.leaver.id)).toBe('held');
    await prisma.accountDeletion.delete({ where: { userId: asked.leaver.id } });
  });

  /** What the game was asked to do with chat accounts, answering `state` each time. */
  function game(state: 'done' | 'working' = 'done') {
    process.env.PLAY_URL = 'https://play.test';
    process.env.ADMIN_API_TOKEN = 'admin-token';
    const asked: Record<string, unknown>[] = [];
    const calls = global.fetch as unknown as jest.Mock;
    calls.mockImplementation(async (url: URL | string, init?: RequestInit) => {
      if (!String(url).endsWith('/chat-account')) return new Response('{}', { status: 202 });
      asked.push(JSON.parse(init!.body as string));
      return Response.json({ state, chats: [], files: [] });
    });
    return asked;
  }
  const askedFor = (asked: Record<string, unknown>[], subject: string) => asked.filter((one) => one.subject === subject);
  const chatRows = (userId: string) => prisma.accountCleanup.findMany({ where: { code: accountCode(userId), kind: 'chat-account' } });

  it('locks the chat account at once, and unlocks it with "Keep my account"', async () => {
    const s = await seed();
    const asked = game();
    await requestDeletion(s.leaver.id, 'keep');
    await keepAccount(s.leaver.id);
    const who = { subject: s.leaver.uuid, email: s.email, chatId: s.chat };
    expect(askedFor(asked, s.leaver.uuid)).toEqual([{ action: 'lock', ...who }, { action: 'unlock', ...who }]);
    expect(await chatRows(s.leaver.id)).toEqual([]);
  });

  it('notes it when a closed chat account is still named in some rooms, and is done with it', async () => {
    const s = await seed();
    game();
    const calls = global.fetch as unknown as jest.Mock;
    calls.mockImplementation(async (url: URL | string) => (String(url).endsWith('/chat-account') ? Response.json({ state: 'done', roomsLeft: 2 }) : new Response('{}', { status: 202 })));
    const code = accountCode(s.leaver.id);
    await prisma.accountCleanup.create({ data: { code, kind: 'chat-account', payload: { action: 'keep', subject: s.leaver.uuid, email: s.email, chatId: s.chat }, nextTryAt: new Date(0) } });
    const seen = jest.mocked(Sentry.captureException);
    seen.mockClear();
    jest.spyOn(console, 'error').mockImplementationOnce(() => undefined);
    await runCleanups(new Date(), 50, { code, kind: 'chat-account' });
    expect(seen).toHaveBeenCalledWith(expect.objectContaining({ message: 'A closed chat account is still named in some rooms' }), expect.objectContaining({ extra: { account: code, rooms: 2 } }));
    expect(await chatRows(s.leaver.id)).toEqual([]);
  });

  it('keeps the unlock to try again when the game cannot be reached, and it stands in for the lock', async () => {
    const s = await seed();
    delete process.env.PLAY_URL;
    await requestDeletion(s.leaver.id, 'keep');
    expect((await chatRows(s.leaver.id)).map((row) => (row.payload as { action: string }).action)).toEqual(['lock']);
    await keepAccount(s.leaver.id);
    const [row, ...more] = await chatRows(s.leaver.id);
    expect(more).toEqual([]);
    expect(row.payload).toMatchObject({ action: 'unlock' });
    expect(row.lastError).toContain('chat_not_set_up');
    await prisma.accountCleanup.deleteMany({ where: { id: row.id } });
  });

  it.each(['its answer is lost', 'the unlock after it fails'])('never leaves a kept account locked: the lock lands late and %s', async (how) => {
    const s = await seed();
    game();
    const calls = global.fetch as unknown as jest.Mock;
    const plain = calls.getMockImplementation()!;
    let locked = false;
    let down = false;
    calls.mockImplementation(async (url: URL | string, init?: RequestInit) => {
      const body = String(url).endsWith('/chat-account') ? JSON.parse(init!.body as string) : {};
      if (body.subject !== s.leaver.uuid) return plain(url, init);
      if (down) return new Response('', { status: 502 });
      if (body.action === 'unlock') locked = false;
      if (body.action === 'lock') {
        await keepAccount(s.leaver.id);
        locked = true;
        down = how !== 'its answer is lost';
        if (!down) throw new Error('The operation was aborted due to timeout');
      }
      return plain(url, init);
    });
    await requestDeletion(s.leaver.id, 'keep');
    await runCleanups(new Date(Date.now() + 1000));
    down = false;
    await runCleanups(new Date(Date.now() + 10 * 60_000));
    expect(locked).toBe(false);
    expect(await chatRows(s.leaver.id)).toEqual([]);
  });

  it.each(['keep', 'erase'] as const)('closes the chat account at the end, as chosen (%s), and waits while the game works', async (messages) => {
    const s = await seed();
    let asked = game('working');
    await requestDeletion(s.leaver.id, messages, longAgo());
    await prisma.accountCleanup.deleteMany({ where: { code: accountCode(s.leaver.id) } });
    expect(await eraseAccount(s.leaver.id)).toBe('erased');
    await runCleanups();
    expect(askedFor(asked, s.leaver.uuid).at(-1)).toMatchObject({ action: messages, subject: s.leaver.uuid, email: s.email, chatId: s.chat, createdBefore: expect.any(Number) });
    const [row] = await chatRows(s.leaver.id);
    expect([row.attempts, row.lastError]).toEqual([0, null]);
    asked = game('done');
    await runCleanups(new Date(Date.now() + 2 * 60_000));
    expect(askedFor(asked, s.leaver.uuid).at(-1)).toMatchObject({ action: messages });
    expect(await chatRows(s.leaver.id)).toEqual([]);
  });

  const refuseChat = () => {
    game();
    const calls = global.fetch as unknown as jest.Mock;
    calls.mockImplementation(async (url: URL | string) => (String(url).endsWith('/chat-account') ? new Response('{}', { status: 409 }) : new Response('{}', { status: 202 })));
  };
  const day = 24 * 60 * 60 * 1000;

  it('stops asking to lock a chat account that is not theirs, and keeps nothing of them for it', async () => {
    const s = await seed();
    refuseChat();
    await requestDeletion(s.leaver.id, 'keep');
    let at = Date.now() + 1000;
    for (let i = 0; i < 4; i++, at += day) {
      await runCleanups(new Date(at));
      expect(await chatRows(s.leaver.id)).toHaveLength(1);
    }
    await runCleanups(new Date(at));
    expect(await chatRows(s.leaver.id)).toEqual([]);
  });

  it('keeps a removal the game refused listed, and finishes it once the account can be shown to be theirs', async () => {
    const s = await seed();
    game();
    await requestDeletion(s.leaver.id, 'erase', longAgo());
    await prisma.accountCleanup.deleteMany({ where: { code: accountCode(s.leaver.id) } });
    expect(await eraseAccount(s.leaver.id)).toBe('erased');
    refuseChat();
    let at = Date.now() + 1000;
    for (let i = 0; i < 6; i++, at += day) await runCleanups(new Date(at));
    const [left] = await chatRows(s.leaver.id);
    expect(left).toMatchObject({ doneAt: null, attempts: 6, lastError: 'A chat account could not be checked as theirs, so it was not read or changed' });
    game('done');
    await runCleanups(new Date(at));
    expect(await chatRows(s.leaver.id)).toEqual([]);
  });

  it('lets an admin end a refused chat removal once it was looked at, and nothing else', async () => {
    const s = await seed();
    game();
    await requestDeletion(s.leaver.id, 'erase', longAgo());
    await prisma.accountCleanup.deleteMany({ where: { code: accountCode(s.leaver.id) } });
    expect(await eraseAccount(s.leaver.id)).toBe('erased');
    const [{ id }] = await chatRows(s.leaver.id);
    const at = (token = 'admin-token', query = `?cleanup=${id}`) =>
      new NextRequest(`http://localhost:3333/api/admin/account-deletions${query}`, { headers: { authorization: `Bearer ${token}` } });
    // Not refused (yet): it is still to be done
    expect((await endStuck(at())).status).toBe(404);
    refuseChat();
    await runCleanups(new Date(Date.now() + 1000));
    const { cleanups } = await (await stuck(at('admin-token', ''))).json();
    expect(cleanups.find((row: { id: string }) => row.id === id)).toMatchObject({ lookedFor: { signIn: s.leaver.uuid, chatId: s.chat } });
    expect(cleanups.every((row: object) => !('payload' in row))).toBe(true);
    expect((await endStuck(at('someone'))).status).toBe(401);
    expect((await endStuck(at('admin-token', ''))).status).toBe(400);
    expect(await chatRows(s.leaver.id)).toHaveLength(1);
    expect((await endStuck(at())).status).toBe(200);
    expect(await chatRows(s.leaver.id)).toEqual([]);
  });

  it('never leaves a data file unlisted when two asks overlap', async () => {
    const s = await seed();
    await requestFile(s.leaver.id);
    await makeFile(s.leaver.id);
    await Promise.all([requestFile(s.leaver.id), requestFile(s.leaver.id)]);
    expect((await prisma.accountFile.findUniqueOrThrow({ where: { userId: s.leaver.id } })).status).toBe('making');
  });
});
