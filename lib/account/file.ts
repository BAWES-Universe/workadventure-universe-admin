import { randomBytes } from 'node:crypto';
import * as Sentry from '@sentry/nextjs';
import { prisma } from '@/lib/db';
import { getBrickLimits } from '@/lib/bot-limits';
import { addNotice } from '@/lib/notices';
import { artifactFiles } from '@/lib/artifact-storage';
import { getOutputStore } from '@/lib/workbench/store';
import { ACCOUNT_DATA, SECRETS, type Entry } from '@/lib/account/registry';
import { personOf, type Person } from '@/lib/account/ids';
import { accountStore } from '@/lib/account/file-store';
import { friendsAsTheySeeThem } from '@/lib/account/friend-rows';
import { STORED } from '@/lib/brick-files';
import { brickFileBytes } from '@/lib/account/brick-file';
import { chatFile, chatFiles, chatMessages, ChatNotTheirs, type ChatPerson, type SentChat, type SentFile } from '@/lib/account/chat';
import { zip, type ZipEntry } from '@/lib/account/zip';

/**
 * "Download my data" (Orbit #508): one ZIP with everything Universe keeps about a person. `data.json` holds their rows, table by
 * table; `chats.json` what they sent in chats; `files/` what they made and sent. Never in it: keys, sign-ins, other people's
 * emails or addresses, their messages, or who reported them.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

type Row = Record<string, unknown>;
type Delegate = { findMany: (args: Record<string, unknown>) => Promise<Row[]> };

const delegate = (model: string): Delegate => (prisma as unknown as Record<string, Delegate>)[model[0].toLowerCase() + model.slice(1)];

/** Their rows of one table, without the columns that never leave. */
async function rowsOf(model: string, entry: Entry, person: Person): Promise<Row[]> {
  const parts = (entry.parts ?? []).filter((part) => part.file !== false);
  if (parts.length === 0) return [];
  const where = parts.length === 1 ? parts[0].mine(person) : { OR: parts.map((part) => part.mine(person)) };
  const hidden = new Set([...SECRETS, ...(entry.omit ?? [])]);
  // One query for the lot: pages with no order could give a row twice and leave another out, and all of it is held here anyway
  const rows = await delegate(model).findMany({ where });
  return rows.map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => !hidden.has(column))));
}

export async function personRows(person: Person): Promise<Record<string, Row[]>> {
  const tables: Record<string, Row[]> = {};
  for (const [model, entry] of Object.entries(ACCOUNT_DATA)) {
    const rows = await rowsOf(model, entry, person);
    if (rows.length > 0) tables[model] = rows;
  }
  return friendsAsTheySeeThem(tables, person.userId);
}

/** Friends and follows are kept by Orbit id: the names that go with them, and nothing else about those people. */
async function namesOfFriends(tables: Record<string, Row[]>, userId: string): Promise<Record<string, string>> {
  const ids = new Set<string>();
  for (const row of [...(tables.Friendship ?? []), ...(tables.Follow ?? []), ...(tables.PlayerBlock ?? [])]) {
    for (const column of ['user1Id', 'user2Id', 'followerId', 'followingId', 'blockedId']) if (typeof row[column] === 'string' && row[column] !== userId) ids.add(row[column] as string);
  }
  const people = await prisma.user.findMany({ where: { id: { in: [...ids] } }, select: { id: true, name: true } });
  return Object.fromEntries(people.map((person) => [person.id, person.name ?? '']));
}

const json = (value: unknown): string => JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? item.toString() : item), 2);

/** A name that is safe inside a ZIP: no folders of its own, nothing that climbs out. */
const safe = (name: string): string => name.replace(/[\\/\u0000-\u001f]+/g, '_').replace(/^\.+/, '_').slice(0, 120) || 'file';

async function bytesOf(key: string): Promise<Uint8Array> {
  const body = await artifactFiles.read(key);
  if (body instanceof Uint8Array) return body;
  return new Uint8Array(await new Response(body).arrayBuffer());
}

const ABOUT = `Your Universe data.

data.json    Everything kept about you in Universe, table by table. "people" gives the names behind the ids of friends and follows.
chats.json   What you sent in chat rooms and direct chats, chat by chat. Other people's messages are not in it.
files/       Your artifacts, files your jobs made for you, files you sent in chats (files/chats/), and files you sent
             to Bricks or they made for you (files/bricks/).

Not in this file:
- The words of encrypted messages. Universe cannot read them, so they are listed with their time only, and files sent in encrypted chats cannot be opened.
- A Brick's copy of a file that cannot be shown to be yours. data.json lists every file a Brick keeps for you.
- Keys and passwords of any kind.
- Other people's emails or addresses, and reports other people made.
`;

/** Past this the ZIP would be too large to open, so later files of chats and Bricks are named instead. */
const SENT_FILES_BYTES = 3 * 1024 ** 3;
const SENT_FILES = 50_000;

/**
 * What they sent in chats. When the chat server cannot be reached this throws, so the file is made again later rather than
 * handed over without it. An account the chat server does not tie to them is said so in the file instead: it will not change.
 */
async function chatsOf(who: ChatPerson): Promise<{ chats: SentChat[]; files: SentFile[]; partial: boolean } | null> {
  try {
    const [said, uploaded] = [await chatMessages(who), await chatFiles(who)];
    return { chats: said.chats, files: uploaded.files, partial: said.partial || uploaded.partial };
  } catch (error) {
    if (error instanceof ChatNotTheirs) return null;
    throw error;
  }
}

async function* contents(person: Person, now: Date): AsyncGenerator<ZipEntry> {
  const tables = await personRows(person);
  const missing: string[] = [];
  const file = async function* (name: string, read: () => Promise<Uint8Array>): AsyncGenerator<ZipEntry> {
    try {
      yield { name, bytes: await read() };
    } catch (error) {
      missing.push(name);
      console.error('[Account] A file could not be read for a data file:', error instanceof Error ? error.message : 'unknown');
    }
  };

  const artifacts = await prisma.artifact.findMany({ where: { ownerId: person.userId }, select: { id: true, title: true, versions: { select: { number: true, fileKey: true, media: true } } } });
  for (const artifact of artifacts) {
    for (const version of artifact.versions) {
      const folder = `files/artifacts/${safe(artifact.title)} (${artifact.id.slice(0, 8)})/${version.number}`;
      yield* file(`${folder}/${safe(version.fileKey.split('/').pop() ?? 'page')}`, () => bytesOf(version.fileKey));
      for (const media of (version.media as unknown as { name: string; key: string }[] | null) ?? []) yield* file(`${folder}/${safe(media.name)}`, () => bytesOf(media.key));
    }
  }
  const results = await prisma.ownedResult.findMany({ where: { ownerId: person.userId }, select: { id: true, name: true, storageKey: true } });
  for (const result of results) yield* file(`files/results/${result.id.slice(0, 8)}-${safe(result.name)}`, () => getOutputStore().get(result.storageKey));

  const who = { subject: person.uuid, email: person.email, chatId: person.matrixChatId };
  const sent = await chatsOf(who);
  const notes: string[] = [];
  let total = 0;
  let taken = 0;
  const room = (size: number) => (total += size) <= SENT_FILES_BYTES && ++taken <= SENT_FILES;
  if (!sent) notes.push('Your chats could not be checked as yours, so they are not in this file. Ask us about them.');
  else {
    if (sent.partial) notes.push('Some of your chats could not be checked as yours, so they are not in this file. Ask us about them.');
    yield { name: 'chats.json', bytes: Buffer.from(json(sent.chats.map(({ name, messages }) => ({ chat: name || 'Chat without a name', messages })))) };
    for (const [index, sentFile] of sent.files.entries()) {
      const name = `files/chats/${index + 1}-${safe(sentFile.name)}`;
      if (room(sentFile.size)) yield* file(name, () => chatFile(who, sentFile.id));
      else missing.push(name);
    }
  }

  // Only a copy known to be theirs: a row alone can name somebody else's file (lib/brick-files.ts)
  const kept = await prisma.botFile.findMany({
    where: { AND: [{ OR: [{ ownerId: person.userId }, { personRef: { in: person.refs }, ownerId: null }] }, STORED] },
    select: { name: true, sizeBytes: true, bucket: true, fileId: true, url: true },
    orderBy: { createdAt: 'asc' },
  });
  // And the ones they deleted that still wait in their deleted files, by the same rule
  const trashed = await prisma.driveTrash.findMany({ where: { ownerId: person.userId }, select: { name: true, sizeBytes: true, row: true }, orderBy: { deletedAt: 'asc' } });
  const waiting = trashed.flatMap(({ name, sizeBytes, row }) => {
    const was = row as { bucket?: string | null; fileId?: string | null; url?: string | null; uploadProven?: boolean; chatKind?: string; source?: string };
    const theirs = was.uploadProven || (was.chatKind === 'dm' && was.source === 'person');
    return theirs ? [{ name, sizeBytes, bucket: was.bucket ?? null, fileId: was.fileId ?? null, url: was.url ?? null }] : [];
  });
  const seen = new Set<string>();
  for (const row of [...kept, ...waiting]) {
    const store = row.bucket && row.fileId ? `${row.bucket}/${row.fileId}` : row.url;
    if (!store || seen.has(store)) continue;
    seen.add(store);
    const name = `files/bricks/${seen.size}-${safe(row.name)}`;
    if (room(row.sizeBytes ?? 0)) yield* file(name, () => brickFileBytes(who, row));
    else missing.push(name);
  }

  yield { name: 'data.json', bytes: Buffer.from(json({ madeAt: now.toISOString(), people: await namesOfFriends(tables, person.userId), tables })) };
  if (missing.length) notes.push(`These files could not be put in this time:\n${missing.join('\n')}`);
  yield { name: 'about.txt', bytes: Buffer.from([ABOUT, ...notes].join('\n') + (notes.length ? '\n' : '')) };
}

export interface FileState {
  status: 'none' | 'making' | 'ready' | 'failed';
  bytes: number | null;
  until: Date | null;
}

export async function fileState(userId: string, now: Date = new Date()): Promise<FileState> {
  const row = await prisma.accountFile.findUnique({ where: { userId } });
  if (!row || (row.expiresAt && row.expiresAt <= now)) return { status: 'none', bytes: null, until: null };
  return { status: row.status as FileState['status'], bytes: row.bytes === null ? null : Number(row.bytes), until: row.expiresAt };
}

/** "Make my file". Asked while one is being made: that one. A ready one is made again. The sweep does the making. */
export async function requestFile(userId: string, now: Date = new Date()): Promise<void> {
  await prisma.$transaction(async (tx) => {
    // Read and written under the person's row, so two asks at once cannot forget a file that the other never saw
    await tx.$queryRaw`SELECT 1 FROM "users" WHERE "id" = ${userId} FOR UPDATE`;
    const row = await tx.accountFile.findUnique({ where: { userId } });
    if (row?.status === 'making') return;
    // The earlier file is listed to be removed with the same write that forgets it, so it cannot be left behind
    if (row?.storageKey) await tx.artifactRetiredFile.createMany({ data: [{ key: row.storageKey }], skipDuplicates: true });
    await tx.accountFile.upsert({
      where: { userId },
      create: { userId, status: 'making', requestedAt: now },
      update: { status: 'making', requestedAt: now, storageKey: null, bytes: null, madeAt: null, expiresAt: null, attempts: 0, nextTryAt: null },
    });
  });
}

/** After this many failed tries the person is told it did not work, and can ask again. */
const MAKE_TRIES = 5;
const RETRY_MS = 10 * 60_000;

export async function makeFile(userId: string, now: Date = new Date()): Promise<'ready' | 'failed' | 'skipped'> {
  // Claimed by moving its next try on: two Orbits never make the same file at once
  const claimed = await prisma.accountFile.updateMany({
    where: { userId, status: 'making', OR: [{ nextTryAt: null }, { nextTryAt: { lte: now } }] },
    data: { nextTryAt: new Date(now.getTime() + RETRY_MS), attempts: { increment: 1 } },
  });
  if (claimed.count !== 1) return 'skipped';
  const row = await prisma.accountFile.findUniqueOrThrow({ where: { userId } });
  const person = await personOf(userId);
  if (!person) return 'skipped';
  const key = `account-files/${randomBytes(24).toString('hex')}.uaf`;
  try {
    let bytes = 0;
    await accountStore().put(key, (async function* () {
      for await (const chunk of zip(contents(person, now))) {
        bytes += chunk.length;
        yield chunk;
      }
    })());
    const { accountFileDays } = await getBrickLimits();
    const expiresAt = new Date(now.getTime() + accountFileDays * DAY_MS);
    const kept = await prisma.accountFile.updateMany({ where: { userId, status: 'making' }, data: { status: 'ready', storageKey: key, bytes, madeAt: now, expiresAt, nextTryAt: null } });
    if (kept.count !== 1) {
      await accountStore().remove(key);
      return 'skipped';
    }
    await addNotice({ userId, kind: 'account_file', dedupeKey: `account-file:${key.slice(-24)}`, title: 'Your data file is ready', body: `You can download it for ${accountFileDays} days.`, href: '/admin/you' });
    return 'ready';
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'account', step: 'make-file' } });
    console.error('[Account] A data file could not be made:', error instanceof Error ? error.message : 'unknown');
    await accountStore().remove(key).catch(() => undefined);
    if (row.attempts >= MAKE_TRIES) await prisma.accountFile.updateMany({ where: { userId, status: 'making' }, data: { status: 'failed', nextTryAt: null } });
    return 'failed';
  }
}

/** The ready file, opened as it is read. Null when there is none any more. */
export async function openFile(userId: string, now: Date = new Date()): Promise<{ body: AsyncIterable<Uint8Array>; bytes: number } | null> {
  const row = await prisma.accountFile.findUnique({ where: { userId } });
  if (!row || row.status !== 'ready' || !row.storageKey || !row.expiresAt || row.expiresAt <= now) return null;
  return { body: await accountStore().get(row.storageKey), bytes: Number(row.bytes ?? 0) };
}

/** Takes files whose days are over out of storage. A file that will not go stays listed and is tried again. */
export async function removeExpiredFiles(now: Date = new Date()): Promise<number> {
  const rows = await prisma.accountFile.findMany({ where: { expiresAt: { lte: now } }, take: 100 });
  let removed = 0;
  for (const row of rows) {
    try {
      if (row.storageKey) await accountStore().remove(row.storageKey);
      removed += (await prisma.accountFile.deleteMany({ where: { userId: row.userId, expiresAt: { lte: now } } })).count;
    } catch (error) {
      console.error('[Account] An old data file could not be removed, will try again:', error instanceof Error ? error.message : 'unknown');
    }
  }
  return removed;
}
