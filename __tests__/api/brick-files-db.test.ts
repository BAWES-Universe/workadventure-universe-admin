/**
 * A Brick's files in one place (game #2003), against a real database: only the owner's own files of their own Brick,
 * what it made apart from what they sent, how each was shared, Delete only for what they sent (with the uploader's copy
 * queued for removal and the text kept from it gone), and nothing for anyone else. Runs only with ROLES_DB_TEST=yes and a
 * DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/brick-files-db.test.ts
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));

import { prisma } from '@/lib/db';
import { storedPlayerId } from '@/lib/player-id';
import { getSessionUser } from '@/lib/auth-session';
import { createBrick } from '@/lib/brick-create';
import { GET as listFiles } from '@/app/api/bricks/[id]/files/route';
import { DELETE as deleteFile } from '@/app/api/bricks/[id]/files/[fileId]/route';
import { GET as pending, POST as confirm } from '@/app/api/bot-files/removals/route';
import { POST as forget } from '@/app/api/bots/[id]/forget/route';
import { confirmFileRemovals, deleteFileRows, deleteSentFile, dropRefusedCopy, goingCopies, idsALinkHolds, linkedFileId, pendingFileRemovals, FILES_PAGE, MADE_SHOWN, SEARCH_MAX_LENGTH } from '@/lib/brick-files';
import { getServerLimits } from '@/lib/bot-limits';
import { emptyTrash, restoreFile } from '@/lib/drive-trash';
import { addFile, passBotGate, pruneGoneFiles } from '@/lib/bot-files';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const session = getSessionUser as jest.Mock;
const SERVICE_TOKEN = 'service-secret';
const tag = randomUUID().slice(0, 8);
const people: Record<string, { id: string; uuid: string }> = {};
let brickId = '';
let otherBrickId = '';
const DAY = 24 * 60 * 60 * 1000;
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const fileParams = (id: string, fileId: string) => ({ params: Promise.resolve({ id, fileId }) });
const uploaderId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

type Who = 'sara' | 'omar' | 'root' | 'guest' | null;
function as(who: Who, path: string, method = 'GET') {
  session.mockResolvedValue(who ? { id: people[who].id, uuid: people[who].uuid, email: `${who}-${tag}@example.test`, name: who, tags: [], isSuperAdmin: who === 'root' } : null);
  return new NextRequest(`http://localhost${path}`, { method });
}
const botServer = (path: string, init: { method?: string; body?: unknown } = {}) =>
  new NextRequest(`http://localhost${path}`, { method: init.method ?? 'GET', headers: { authorization: `Bearer ${SERVICE_TOKEN}`, 'content-type': 'application/json' }, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });

interface Listed {
  id: string;
  name: string;
  audience: string;
  store: { bucket?: string; fileId?: string };
}
interface FilesAnswer {
  made: { files: Listed[]; total: number; artifacts: number; fileTotal: number; nextCursor: string | null };
  sent: { files: Listed[]; total: number; nextCursor: string | null };
  computer: unknown;
  count: number;
  bytes: number;
}
interface PageAnswer {
  section: string;
  files: Listed[];
  total: number;
  nextCursor: string | null;
}

let counter = 0;
function file(botId: string, ownerId: string | null, extra: Record<string, unknown> = {}) {
  counter += 1;
  return prisma.botFile.create({
    data: { botId, number: counter, ownerId, source: 'person', kind: 'document', name: `file-${counter}.pdf`, sizeBytes: 1000, bucket: 'refs', fileId: `${uploaderId(counter)}.pdf`, chatKind: 'dm', chatRef: 'room-1', seenBy: [], ...extra },
  });
}

run('a Brick’s files (real database)', () => {
  beforeAll(async () => {
    process.env.BOT_SERVICE_TOKEN = SERVICE_TOKEN;
    process.env.UPLOADER_URL = 'https://play.test/uploader';
    process.env.S3_CDN_USER_REFS_PUBLIC_URL = 'https://cdn.test';
    for (const name of ['sara', 'omar', 'root', 'guest']) {
      const user = await prisma.user.create({ data: { uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, name, isGuest: name === 'guest' } });
      people[name] = { id: user.id, uuid: user.uuid };
    }
    brickId = (await createBrick({ ownerId: people.sara.id, name: 'Brick' })).id;
    otherBrickId = (await createBrick({ ownerId: people.sara.id, name: 'Recipes' })).id;
  });

  afterAll(async () => {
    await prisma.botFileRemoval.deleteMany({ where: { botId: { in: [brickId, otherBrickId] } } });
    await prisma.artifact.deleteMany({ where: { makerBotId: { in: [brickId, otherBrickId] } } });
    await prisma.bot.deleteMany({ where: { id: { in: [brickId, otherBrickId] } } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(people).map((person) => person.id) } } });
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.botFile.deleteMany({ where: { botId: { in: [brickId, otherBrickId] } } });
    await prisma.driveTrash.deleteMany({ where: { botId: { in: [brickId, otherBrickId] } } });
    await prisma.botFileRemoval.deleteMany({ where: { botId: { in: [brickId, otherBrickId] } } });
    await prisma.artifact.deleteMany({ where: { makerBotId: { in: [brickId, otherBrickId] } } });
  });

  async function read(who: Who, id = brickId) {
    const answer = await listFiles(as(who, `/api/bricks/${id}/files`), params(id));
    return { status: answer.status, body: (await answer.json()) as FilesAnswer };
  }

  /** One page of one list: `query` is what follows the ? in the address. */
  async function page(query: string, who: Who = 'sara', id = brickId) {
    const answer = await listFiles(as(who, `/api/bricks/${id}/files?${query}`), params(id));
    return { status: answer.status, body: (await answer.json()) as PageAnswer };
  }

  /** Every page of a list, one after the other, the way the game's "Show more" and its export walk it. */
  async function walk(section: 'made' | 'sent', extra = '', first?: { files: Listed[]; nextCursor: string | null }) {
    const names: string[] = [];
    const ids: string[] = [];
    let cursor: string | null = first ? first.nextCursor : null;
    for (const one of first?.files ?? []) {
      names.push(one.name);
      ids.push(one.id);
    }
    let pages = first ? 1 : 0;
    do {
      if (!first || cursor) {
        const { status, body } = await page(`section=${section}${extra}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        expect(status).toBe(200);
        for (const one of body.files) {
          names.push(one.name);
          ids.push(one.id);
        }
        cursor = body.nextCursor;
        pages += 1;
      }
    } while (cursor);
    return { names, ids, pages };
  }

  /** `count` files at once, one a minute older than the last (or all at one moment), named name-1, name-2 ... newest first. */
  async function many(count: number, over: Record<string, unknown> = {}, { sameMoment = false, name = 'sent', owner = people.sara.id }: { sameMoment?: boolean; name?: string; owner?: string | null } = {}) {
    const base = Date.now() - 30 * 60 * 1000;
    const data = Array.from({ length: count }, (_, index) => {
      counter += 1;
      return { botId: brickId, number: counter, ownerId: owner, source: 'person', kind: 'document', name: `${name}-${index + 1}.pdf`, sizeBytes: 10, bucket: 'refs', fileId: `${uploaderId(counter)}.pdf`, chatKind: 'dm', chatRef: 'room-1', seenBy: [], createdAt: new Date(sameMoment ? base : base - index * 60 * 1000), ...over };
    });
    await prisma.botFile.createMany({ data });
  }

  it('lists what it made, what they sent, and how many things it made in all, with their sizes', async () => {
    await file(brickId, people.sara.id, { source: 'bot', name: 'visa-receipt.pdf', sizeBytes: 212_000, createdAt: new Date(Date.now() - 3 * DAY) });
    await file(brickId, people.sara.id, { source: 'bot', name: 'bakery.xlsx', sizeBytes: 48_000, createdAt: new Date(Date.now() - 2 * DAY) });
    await file(brickId, people.sara.id, { source: 'bot', name: 'older.png', kind: 'image', sizeBytes: 5_000, createdAt: new Date(Date.now() - 9 * DAY) });
    await file(brickId, people.sara.id, { name: 'passport-and-ticket.pdf', sizeBytes: 1_400_000 });
    await prisma.artifact.create({ data: { ownerId: people.sara.id, makerBotId: brickId, makerName: 'Brick', title: 'Trip page', kind: 'page' } });
    const { status, body } = await read('sara');
    expect(status).toBe(200);
    // The latest two it made are named, newest first; the rest are one tap away
    expect(body.made.files.map((f) => f.name)).toEqual(['bakery.xlsx', 'visa-receipt.pdf']);
    expect(body.made).toMatchObject({ total: 4, artifacts: 1 });
    expect(body.sent.files.map((f) => f.name)).toEqual(['passport-and-ticket.pdf']);
    expect(body.sent.total).toBe(1);
    expect(body.count).toBe(4);
    expect(body.bytes).toBe(212_000 + 48_000 + 5_000 + 1_400_000);
    expect(body.computer).toBeNull();
    expect(body.made.files[0]).toMatchObject({ store: { bucket: 'refs', fileId: expect.stringMatching(/\.pdf$/) } });
  });

  it('says how each file was shared when it came: only the Brick and the person, or in a nearby chat with others there', async () => {
    await file(brickId, people.sara.id, { name: 'dm.pdf', chatKind: 'dm', seenBy: [people.sara.uuid] });
    await file(brickId, people.sara.id, { name: 'alone-nearby.pdf', chatKind: 'nearby', seenBy: [people.sara.uuid] });
    await file(brickId, people.sara.id, { name: 'crowd.pdf', chatKind: 'nearby', seenBy: [people.sara.uuid, 'omar-uuid', 'noura-uuid'] });
    // From before it was recorded who was there: never called private
    await file(brickId, people.sara.id, { name: 'old-nearby.pdf', chatKind: 'nearby', seenBy: [] });
    const { body } = await read('sara');
    const byName = Object.fromEntries(body.sent.files.map((f) => [f.name, f.audience]));
    expect(byName).toEqual({ 'dm.pdf': 'you', 'alone-nearby.pdf': 'you', 'crowd.pdf': 'chat', 'old-nearby.pdf': 'chat' });
  });

  it('lists only this Brick’s files and only the owner’s own, never another person’s or another Brick’s', async () => {
    await file(brickId, people.sara.id, { name: 'mine.pdf' });
    await file(brickId, people.omar.id, { name: 'omars.pdf' });
    await file(brickId, null, { name: 'a-guests.pdf', expiresAt: new Date(Date.now() + DAY) });
    await file(otherBrickId, people.sara.id, { name: 'recipes.pdf' });
    const { body } = await read('sara');
    expect(body.sent.files.map((f) => f.name)).toEqual(['mine.pdf']);
    expect((await read('sara', otherBrickId)).body.sent.files.map((f) => f.name)).toEqual(['recipes.pdf']);
  });

  it('leaves out a file that has gone', async () => {
    await file(brickId, people.sara.id, { name: 'expired.pdf', expiresAt: new Date(Date.now() - 1000) });
    await file(brickId, people.sara.id, { name: 'fresh.pdf' });
    expect((await read('sara')).body.sent.files.map((f) => f.name)).toEqual(['fresh.pdf']);
  });

  it('gives nobody else the list or a delete: not another person, not a super admin, not a guest', async () => {
    const mine = await file(brickId, people.sara.id);
    for (const who of ['omar', 'root'] as const) {
      expect((await read(who)).status).toBe(404);
      expect((await deleteFile(as(who, `/api/bricks/${brickId}/files/${mine.id}`, 'DELETE'), fileParams(brickId, mine.id))).status).toBe(404);
    }
    expect((await read('guest')).status).toBe(403);
    expect((await read(null)).status).toBe(401);
    expect((await read('sara', 'no-such-brick')).status).toBe(404);
    expect(await prisma.botFile.count({ where: { id: mine.id } })).toBe(1);
  });

  it('deletes a file they sent: gone from the list, its text with it, and its uploader copy queued for removal by place only once its 30 days in Deleted files end', async () => {
    const sent = await file(brickId, people.sara.id, { name: 'passport.pdf' });
    await prisma.botFilePart.create({ data: { botFileId: sent.id, number: 1, start: 0, text: 'passport number 12345' } });
    const answer = await deleteFile(as('sara', `/api/bricks/${brickId}/files/${sent.id}`, 'DELETE'), fileParams(brickId, sent.id));
    expect(answer.status).toBe(200);
    expect(await prisma.botFile.count({ where: { id: sent.id } })).toBe(0);
    expect(await prisma.botFilePart.count({ where: { botFileId: sent.id } })).toBe(0);
    // It waits in Deleted files, so nothing is removed from the uploader yet
    expect(await prisma.botFileRemoval.count({ where: { botId: brickId } })).toBe(0);
    expect(await emptyTrash(people.sara.id)).toBe(1);
    const removals = await prisma.botFileRemoval.findMany({ where: { botId: brickId } });
    expect(removals).toHaveLength(1);
    expect(removals[0]).toMatchObject({ bucket: 'refs', fileId: sent.fileId });
    expect(JSON.stringify(removals)).not.toContain('passport');
    expect((await read('sara')).body.sent.total).toBe(0);
    // Again: it is not there
    expect((await deleteFile(as('sara', `/api/bricks/${brickId}/files/${sent.id}`, 'DELETE'), fileParams(brickId, sent.id))).status).toBe(404);
  });

  it('does not delete what the Brick made, someone else’s file, or a file of another Brick', async () => {
    const made = await file(brickId, people.sara.id, { source: 'bot' });
    const theirs = await file(brickId, people.omar.id);
    const elsewhere = await file(otherBrickId, people.sara.id);
    for (const row of [made, theirs, elsewhere]) {
      expect((await deleteFile(as('sara', `/api/bricks/${brickId}/files/${row.id}`, 'DELETE'), fileParams(brickId, row.id))).status).toBe(404);
      expect(await prisma.botFile.count({ where: { id: row.id } })).toBe(1);
    }
    expect(await prisma.botFileRemoval.count({ where: { botId: brickId } })).toBe(0);
  });

  /** How many times the bot server is asked to take this stored file out. */
  const handedOut = async (fileId: string) => (await pendingFileRemovals()).filter((removal) => removal.fileId === fileId).length;

  it('hands out the uploader copy only when no other row still opens the same stored file, also when the last two are deleted at the same moment', async () => {
    const one = await file(brickId, people.sara.id, { fileId: 'shared-copy.pdf' });
    const two = await file(brickId, people.sara.id, { fileId: 'shared-copy.pdf' });
    const del = (id: string) => deleteFile(as('sara', `/api/bricks/${brickId}/files/${id}`, 'DELETE'), fileParams(brickId, id));
    // One of two: the other still opens that file, so it stays in the uploader
    expect((await del(one.id)).status).toBe(200);
    expect(await handedOut('shared-copy.pdf')).toBe(0);
    expect((await del(two.id)).status).toBe(200);
    await emptyTrash(people.sara.id);
    expect(await handedOut('shared-copy.pdf')).toBe(1);
    // Both at the same moment: the file is not left behind
    const three = await file(brickId, people.sara.id, { fileId: 'shared-race.pdf' });
    const four = await file(brickId, people.sara.id, { fileId: 'shared-race.pdf' });
    const both = await Promise.all([del(three.id), del(four.id)]);
    expect(both.map((answer) => answer.status)).toEqual([200, 200]);
    await emptyTrash(people.sara.id);
    expect(await handedOut('shared-race.pdf')).toBe(1);
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
  });

  it.each(['under its id', 'as a link'])('holds a file two Bricks share while the other keeps it %s, and hands it out when that row goes', async (kept) => {
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
    const shared = `${uploaderId(kept === 'as a link' ? 921 : 920)}.pdf`;
    const here = await file(brickId, people.sara.id, { chatKind: 'nearby', uploadProven: true, fileId: shared });
    const there = await file(otherBrickId, people.sara.id, { chatKind: 'nearby', uploadProven: true, ...(kept === 'as a link' ? { bucket: null, fileId: null, url: `https://cdn.test/${shared}` } : { fileId: shared, bucket: here.bucket }) });
    expect((await deleteFile(as('sara', `/api/bricks/${brickId}/files/${here.id}`, 'DELETE'), fileParams(brickId, here.id))).status).toBe(200);
    await emptyTrash(people.sara.id);
    expect(await handedOut(shared)).toBe(0);
    // As a Forget or the days a nearby file is kept take a row: nothing is asked for again
    await deleteFileRows({ id: there.id });
    expect(await handedOut(shared)).toBe(1);
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
  });

  it.each(['under its id', 'as a link'])('keeps the copy while one row naming it waits in Deleted files, kept %s, and it can still come back', async (kept) => {
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
    const shared = `${uploaderId(kept === 'as a link' ? 941 : 940)}.pdf`;
    const stored = kept === 'as a link' ? { bucket: null, fileId: null, url: `https://cdn.test/${shared}` } : { fileId: shared };
    const here = await file(brickId, people.sara.id, { uploadProven: true, ...stored });
    const there = await file(otherBrickId, people.sara.id, { uploadProven: true, ...stored });
    expect((await deleteFile(as('sara', `/api/bricks/${brickId}/files/${here.id}`, 'DELETE'), fileParams(brickId, here.id))).status).toBe(200);
    // The other row goes by itself (a Forget, days up): the one in Deleted files still opens the file
    await deleteFileRows({ id: there.id });
    expect(await handedOut(shared)).toBe(0);
    expect(await restoreFile(people.sara.id, here.id)).toBe(true);
    expect(await handedOut(shared)).toBe(0);
    expect((await deleteFile(as('sara', `/api/bricks/${brickId}/files/${here.id}`, 'DELETE'), fileParams(brickId, here.id))).status).toBe(200);
    await emptyTrash(people.sara.id);
    expect(await handedOut(shared)).toBe(1);
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
  });

  it('queues no removal for a file that is only a link', async () => {
    const link = await file(brickId, people.sara.id, { bucket: null, fileId: null, url: 'https://example.test/a.pdf' });
    expect((await deleteFile(as('sara', `/api/bricks/${brickId}/files/${link.id}`, 'DELETE'), fileParams(brickId, link.id))).status).toBe(200);
    expect(await prisma.botFileRemoval.count({ where: { botId: brickId } })).toBe(0);
  });

  it('hands the bot server what to remove, and forgets it only when told it is done', async () => {
    const sent = await file(brickId, people.sara.id);
    await deleteFile(as('sara', `/api/bricks/${brickId}/files/${sent.id}`, 'DELETE'), fileParams(brickId, sent.id));
    await emptyTrash(people.sara.id);
    expect((await pending(new NextRequest('http://localhost/api/bot-files/removals'))).status).toBe(401);
    const asked = await pending(botServer('/api/bot-files/removals'));
    const { removals } = (await asked.json()) as { removals: { id: string; bucket: string; fileId: string }[] };
    expect(removals.filter((removal) => removal.fileId === sent.fileId)).toHaveLength(1);
    const ids = removals.map((removal) => removal.id);
    const done = await confirm(botServer('/api/bot-files/removals', { method: 'POST', body: { ids } }));
    expect(done.status).toBe(200);
    expect(await prisma.botFileRemoval.count({ where: { id: { in: ids }, removedAt: null } })).toBe(0);
    expect((await pendingFileRemovals(brickId)).filter((removal) => ids.includes(removal.id))).toEqual([]);
    expect((await confirm(botServer('/api/bot-files/removals', { method: 'POST', body: { ids: [] } }))).status).toBe(400);
  });

  it.each(['before its Brick was checked', 'after its Brick was checked'])('lists what a person sent for removal where the Brick was purged %s, and leaves what the Brick made', async (when) => {
    const gone = (await createBrick({ ownerId: people.sara.id, name: 'Gone' })).id;
    await prisma.brickPurge.create({ data: { botId: gone, ownerId: people.sara.id, nextTryAt: new Date(), purgedAt: new Date() } });
    if (when.startsWith('before')) await prisma.bot.delete({ where: { id: gone } });
    const from = when.startsWith('before') ? 99_950 : 99_960;
    for (const [n, source, kind] of [[0, 'person', 'dm'], [1, 'person', 'nearby'], [2, 'bot', 'dm']] as const) {
      const sending = addFile({ botId: gone, person: { signedIn: true, identifier: people.sara.uuid }, chat: { kind, ref: 'x-1' }, name: 'late.pdf', source, kind: 'document', store: { bucket: 'refs', fileId: `${uploaderId(from + n)}.pdf` }, uploadProven: true } as unknown as Parameters<typeof addFile>[0]);
      await expect(sending).rejects.toMatchObject({ code: 'bot_not_found' });
    }
    expect((await pendingFileRemovals(gone)).map((removal) => removal.fileId).sort()).toEqual([`${uploaderId(from)}.pdf`, `${uploaderId(from + 1)}.pdf`]);
  });

  describe('a reference that comes while a stored copy is on its way out', () => {
    const add = (fileId: string, as: 'id' | 'link' | { url: string }) =>
      addFile({ botId: otherBrickId, person: { signedIn: true, identifier: people.sara.uuid }, chat: { kind: 'dm', ref: 'dm-1' }, name: 'again.pdf', source: 'person', kind: 'document', store: as === 'id' ? { bucket: 'refs', fileId } : as === 'link' ? { url: `https://cdn.test/${fileId}` } : as } as unknown as Parameters<typeof addFile>[0]).then(
        () => 'added',
        (error) => error.code as string,
      );
    const deleted = async (n: number) => {
      const row = await file(brickId, people.sara.id, { fileId: `${uploaderId(n)}.pdf` });
      await deleteFile(as('sara', `/api/bricks/${brickId}/files/${row.id}`, 'DELETE'), fileParams(brickId, row.id));
      await emptyTrash(people.sara.id);
      return row.fileId!;
    };

    it.each(['id', 'link'] as const)('keeps the copy when the reference (by %s) gets in before the handout', async (as_) => {
      const fileId = await deleted(as_ === 'id' ? 930 : 931);
      expect(await add(fileId, as_)).toBe('added');
      expect(await handedOut(fileId)).toBe(0);
    });

    it.each(['id', 'link'] as const)('refuses a reference (by %s) after the handout, and after the bot server confirmed it', async (as_) => {
      const fileId = await deleted(as_ === 'id' ? 932 : 933);
      expect(await handedOut(fileId)).toBe(1);
      expect(await add(fileId, as_)).toBe('gone');
      // Asked again until confirmed
      const [removal] = (await pendingFileRemovals(brickId)).filter((one) => one.fileId === fileId);
      expect(await confirmFileRemovals([removal.id])).toBe(1);
      expect(await confirmFileRemovals([removal.id])).toBe(0);
      expect(await handedOut(fileId)).toBe(0);
      expect(await add(fileId, as_)).toBe('gone');
      expect(await prisma.botFile.count({ where: { botId: otherBrickId } })).toBe(0);
      // However long ago that was: a link somebody saved is never taken again
      await prisma.botFileRemoval.update({ where: { id: removal.id }, data: { removedAt: new Date(Date.now() - 400 * DAY) } });
      await pendingFileRemovals(brickId);
      expect(await add(fileId, 'id')).toBe('gone');
      expect(await add(fileId, 'link')).toBe('gone');
    });

    it('refuses a link written another way that the handout would have counted', async () => {
      const fileId = await deleted(934);
      expect(await handedOut(fileId)).toBe(1);
      for (const url of [`https://cdn.test./${fileId}`, `http://cdn.test//${fileId}?x=1`]) expect(await add(fileId, { url })).toBe('gone');
      // Somebody else's file of the same name is theirs
      expect(await add(fileId, { url: `https://elsewhere.test/${fileId}` })).toBe('added');
    });

    it('can ask about a link of a shared list however long its end is, also one with an emoji in it', async () => {
      const link = `https://cdn.test/${'a'.repeat(299)}\u{1F600}b`;
      const going = await prisma.$transaction((tx) => goingCopies(tx, idsALinkHolds(link, true)));
      expect(going.size).toBe(0);
    });

    it('refuses a copy the older list asked for, also after the bot server confirmed it', async () => {
      const fileId = `${uploaderId(950)}.pdf`;
      const old = await prisma.botFileRemovalEarlier.create({ data: { botId: brickId, bucket: 'refs', fileId } });
      expect(await add(fileId, 'id')).toBe('gone');
      expect(await confirmFileRemovals([old.id])).toBe(1);
      expect(await confirmFileRemovals([old.id])).toBe(0);
      expect(await prisma.botFileRemovalEarlier.count({ where: { id: old.id } })).toBe(0);
      expect(await add(fileId, 'id')).toBe('gone');
      expect(await add(fileId, 'link')).toBe('gone');
      expect(await handedOut(fileId)).toBe(0);
    });

    it('never ends with a row naming a copy that was handed out, when both happen at once', async () => {
      for (let n = 0; n < 8; n += 1) {
        const fileId = await deleted(940 + n);
        const [answer, times] = await Promise.all([add(fileId, 'id'), handedOut(fileId)]);
        expect([answer, times]).toEqual(times === 0 ? ['added', 0] : ['gone', 1]);
      }
    });
  });

  describe('more than the first look shows', () => {
    it('reaches every one of 130 sent files, newest first, none twice, and counts them all', async () => {
      await many(130);
      const { body } = await read('sara');
      expect(body.sent.files).toHaveLength(FILES_PAGE);
      expect(body.sent.total).toBe(130);
      expect(body.count).toBe(130);
      expect(body.bytes).toBe(1300);
      expect(body.sent.nextCursor).not.toBeNull();
      expect(body.sent.files[0].name).toBe('sent-1.pdf');
      const all = await walk('sent', '', body.sent);
      expect(all.names).toHaveLength(130);
      expect(new Set(all.ids).size).toBe(130);
      expect(all.names).toEqual(Array.from({ length: 130 }, (_, index) => `sent-${index + 1}.pdf`));
      expect(all.pages).toBe(Math.ceil(130 / FILES_PAGE));
    });

    it('lists no more than a page whatever is asked for, and says the first look is the last page when it is', async () => {
      await many(3);
      expect((await read('sara')).body.sent.nextCursor).toBeNull();
      await many(FILES_PAGE + 5, {}, { name: 'more' });
      for (const limit of ['1000', '0', '-4', 'many', '2.5']) {
        expect((await page(`section=sent&limit=${limit}`)).body.files.length).toBeLessThanOrEqual(FILES_PAGE);
      }
      expect((await page('section=sent&limit=2')).body.files).toHaveLength(2);
      expect((await page('section=sent')).body.total).toBe(FILES_PAGE + 8);
    });

    it('keeps every file in place when many share one moment', async () => {
      await many(FILES_PAGE * 2 + 7, {}, { sameMoment: true });
      const all = await walk('sent');
      expect(all.ids).toHaveLength(FILES_PAGE * 2 + 7);
      expect(new Set(all.ids).size).toBe(FILES_PAGE * 2 + 7);
    });

    it('shows more than two of what it made in the same list, with how many there are', async () => {
      await many(5, { source: 'bot' }, { name: 'made' });
      await prisma.artifact.create({ data: { ownerId: people.sara.id, makerBotId: brickId, makerName: 'Brick', title: 'A page', kind: 'page' } });
      const { body } = await read('sara');
      expect(body.made.files.map((f) => f.name)).toEqual(['made-1.pdf', 'made-2.pdf']);
      expect(MADE_SHOWN).toBe(2);
      expect(body.made).toMatchObject({ fileTotal: 5, artifacts: 1, total: 6 });
      expect(body.made.nextCursor).not.toBeNull();
      const all = await walk('made', '', body.made);
      expect(all.names).toEqual(['made-1.pdf', 'made-2.pdf', 'made-3.pdf', 'made-4.pdf', 'made-5.pdf']);
      // The two lists never mix
      await many(2, {}, { name: 'sent' });
      expect((await walk('made')).names).toHaveLength(5);
      expect((await walk('sent')).names).toHaveLength(2);
    });

    it('lists and counts only live files of the owner: not expired, not gone, not another person’s, not another Brick’s, not without a place', async () => {
      const limits = (await getServerLimits()).files;
      await many(3, {}, { name: 'mine' });
      await many(4, { expiresAt: new Date(Date.now() - 1000) }, { name: 'expired' });
      await many(2, { expiresAt: new Date(Date.now() + DAY) }, { name: 'guest-live', owner: null });
      await many(2, {}, { name: 'omars', owner: people.omar.id });
      await file(otherBrickId, people.sara.id, { name: 'elsewhere.pdf' });
      await many(2, { bucket: null, fileId: null, url: null }, { name: 'nowhere' });
      await many(2, { bucket: '', fileId: '' }, { name: 'empty-place' });
      await many(1, { bucket: null, fileId: null, url: 'https://example.test/x.pdf' }, { name: 'link' });
      if (limits.findable > 0) await many(2, { createdAt: new Date(Date.now() - (limits.findable + 1) * DAY) }, { name: 'too-old' });
      const first = await read('sara');
      const listed = (await walk('sent')).names;
      expect(listed.sort()).toEqual(['link-1.pdf', 'mine-1.pdf', 'mine-2.pdf', 'mine-3.pdf']);
      expect(first.body.sent.total).toBe(4);
      expect(first.body.count).toBe(4);
      expect((await page('section=sent')).body.total).toBe(4);
      // Nobody else gets any of it, and a page is for the owner only
      for (const who of ['omar', 'root'] as const) expect((await page('section=sent', who)).status).toBe(404);
      expect((await page('section=sent', 'guest')).status).toBe(403);
      expect((await page('section=sent', null)).status).toBe(401);
    });

    it('goes on from where it was when files are deleted meanwhile, even the one the page ended on', async () => {
      await many(120);
      const first = await read('sara');
      const next = first.body.sent.nextCursor as string;
      // The person deletes the last file they saw (the cursor's own), one earlier and one that comes later
      const ids = (await walk('sent')).ids;
      for (const id of [first.body.sent.files[FILES_PAGE - 1].id, first.body.sent.files[3].id, ids[FILES_PAGE + 4]]) {
        expect((await deleteFile(as('sara', `/api/bricks/${brickId}/files/${id}`, 'DELETE'), fileParams(brickId, id))).status).toBe(200);
      }
      const rest = await walk('sent', '', { files: [], nextCursor: next });
      // Everything after the page they saw is there once, in order, minus the one deleted from it
      const expected = ids.slice(FILES_PAGE).filter((id) => id !== ids[FILES_PAGE + 4]);
      expect(rest.ids).toEqual(expected);
      expect((await read('sara')).body.sent.total).toBe(117);
    });

    it('goes on when a file is added meanwhile: the new one is not mixed into pages already walked', async () => {
      await many(70);
      const first = await read('sara');
      await many(1, { createdAt: new Date() }, { name: 'brand-new' });
      const rest = await walk('sent', '', { files: [], nextCursor: first.body.sent.nextCursor });
      expect(rest.names).toEqual(Array.from({ length: 20 }, (_, index) => `sent-${FILES_PAGE + index + 1}.pdf`));
    });

    it('searches the whole set by name, by page, for the owner’s own live files only', async () => {
      await many(70, {}, { name: 'invoice' });
      await many(5, {}, { name: 'Passport' });
      await many(3, { source: 'bot' }, { name: 'passport-made' });
      await many(4, { expiresAt: new Date(Date.now() - 1000) }, { name: 'passport-old' });
      await many(2, {}, { name: 'passport-omar', owner: people.omar.id });
      const found = await page('section=sent&q=PASSPORT');
      expect(found.body.total).toBe(5);
      expect(found.body.files.map((f) => f.name).sort()).toEqual(Array.from({ length: 5 }, (_, index) => `Passport-${index + 1}.pdf`));
      expect((await page('section=made&q=passport')).body.total).toBe(3);
      // The oldest of 70 is found though the first look never listed it
      const oldest = await page('section=sent&q=invoice-70');
      expect(oldest.body.files.map((f) => f.name)).toEqual(['invoice-70.pdf']);
      expect(oldest.body.nextCursor).toBeNull();
      // A search with many results goes on by cursor too
      const all = await walk('sent', '&q=invoice');
      expect(all.names).toHaveLength(70);
      expect(all.pages).toBe(2);
      expect((await page('section=sent&q=nothing-like-this')).body).toMatchObject({ files: [], total: 0, nextCursor: null });
    });

    it('takes odd searches in its stride: blank, very long, with wildcards, with a character the database cannot search', async () => {
      await many(3, {}, { name: 'report' });
      expect((await page('section=sent&q=')).body.total).toBe(3);
      expect((await page('section=sent&q=%20%20')).body.total).toBe(3);
      expect((await page(`section=sent&q=${'x'.repeat(SEARCH_MAX_LENGTH * 10)}`)).status).toBe(200);
      expect((await page('section=sent&q=%00')).status).toBe(200);
      expect((await page('section=sent&q=rep%00ort')).body.total).toBe(3);
      expect((await page('section=sent&q=%25')).status).toBe(200);
      expect((await page('section=sent&q=%27%3B%20drop%20table%20bot_files%3B--')).body.total).toBe(0);
      expect(await prisma.botFile.count({ where: { botId: brickId } })).toBe(3);
    });

    it('takes % _ and \\ in a search as the characters they are, never as wildcards', async () => {
      await many(1, {}, { name: 'a_b' });
      await many(1, {}, { name: 'axb' });
      await many(1, {}, { name: '100% done' });
      await many(1, {}, { name: '100 percent' });
      await many(1, {}, { name: 'back\\slash' });
      const names = async (q: string) => (await page(`section=sent&q=${encodeURIComponent(q)}`)).body.files.map((f) => f.name).sort();
      expect(await names('a_b')).toEqual(['a_b-1.pdf']);
      expect(await names('%')).toEqual(['100% done-1.pdf']);
      expect(await names('_')).toEqual(['a_b-1.pdf']);
      expect(await names('100%')).toEqual(['100% done-1.pdf']);
      expect(await names('\\')).toEqual(['back\\slash-1.pdf']);
      expect(await names('a%b')).toEqual([]);
      expect((await page('section=sent&q=%25')).body.total).toBe(1);
    });

    it('refuses a list it does not have and a place in it that it never gave out', async () => {
      await many(60);
      expect((await page('section=artifacts')).status).toBe(400);
      expect((await page('section=sent&cursor=not-a-cursor!')).status).toBe(400);
      expect((await page(`section=sent&cursor=${Buffer.from('abc:def').toString('base64url')}`)).status).toBe(400);
      expect((await page(`section=sent&cursor=${Buffer.from('99999999999999999999:x').toString('base64url')}`)).status).toBe(400);
      expect((await page('section=sent&cursor=')).status).toBe(200);
      const cursor = (await read('sara')).body.sent.nextCursor as string;
      // A place in one Brick's list is only a place in time: it shows nothing of another Brick
      expect((await page(`section=sent&cursor=${cursor}`, 'sara', otherBrickId)).body.files).toEqual([]);
    });
  });

  it('queues the stored file of a guest’s direct message once its day is over', async () => {
    const row = await file(brickId, null, { expiresAt: new Date(Date.now() - DAY) });
    await pruneGoneFiles();
    expect(await prisma.botFile.count({ where: { id: row.id } })).toBe(0);
    expect(await prisma.botFileRemoval.count({ where: { bucket: row.bucket!, fileId: row.fileId! } })).toBe(1);
    await prisma.botFileRemoval.deleteMany({ where: { bucket: row.bucket!, fileId: row.fileId! } });
  });

  it('takes more stored copies than one statement holds, each listed once', async () => {
    await many(2100);
    expect(await deleteFileRows({ botId: brickId })).toBe(2100);
    expect(await prisma.botFileRemoval.count({ where: { botId: brickId } })).toBe(2100);
  });

  it('takes the stored copy of a direct message file with its row, and leaves one a nearby chat or another row still names', async () => {
    const alone = await file(brickId, people.sara.id);
    const twice = await file(brickId, people.sara.id);
    await file(otherBrickId, people.omar.id, { bucket: twice.bucket, fileId: twice.fileId });
    const nearby = await file(brickId, people.sara.id, { chatKind: 'nearby' });
    const both = await file(brickId, people.sara.id);
    await file(brickId, people.sara.id, { bucket: both.bucket, fileId: both.fileId, chatKind: 'nearby' });
    const link = await file(brickId, people.sara.id, { bucket: null, fileId: null, url: 'https://files.test/a.pdf' });
    expect(await deleteFileRows({ botId: brickId, id: { notIn: [nearby.id, link.id] } })).toBe(4);
    expect((await prisma.botFileRemoval.findMany({ where: { botId: brickId } })).map((row) => row.fileId)).toEqual([alone.fileId]);
    // A nearby file and a link go with no listing
    expect(await deleteFileRows({ botId: brickId })).toBe(2);
    expect(await prisma.botFileRemoval.count({ where: { botId: brickId } })).toBe(1);
  });

  // A bucket with a public address answers an upload with a plain link, so a row keeps only that
  const asLink = (url: string) => ({ bucket: null, fileId: null, url });
  /** What the bot server is asked to take out for this Brick: one a row still names waits. */
  const listed = async () => (await pendingFileRemovals(brickId)).map((row) => row.fileId).sort();

  it('takes the stored copy of a direct message file kept as a link, by the id the link ends in', async () => {
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
    await prisma.botFile.deleteMany({ where: { botId: brickId } });
    const [theirs, made, named, nearbyToo, shared, sentOn, ownPath] = [901, 902, 903, 904, 905, 906, 907].map((n) => `${uploaderId(n)}.png`);
    await file(brickId, people.sara.id, asLink(`https://cdn.test/gens/${theirs}`));
    await file(brickId, people.sara.id, { source: 'bot', uploadProven: true, ...asLink(`https://cdn.test/${made}`) });
    await file(brickId, people.sara.id, { source: 'bot', uploadProven: true, ...asLink(`https://play.test/uploader/upload-file/${ownPath}`) });
    // Another row still ends in it: a Brick's file of somebody else, or one sent in a nearby chat
    await file(brickId, people.sara.id, asLink(`https://cdn.test/${named}`));
    await file(otherBrickId, people.omar.id, asLink(`https://cdn.test/${named}`));
    await file(brickId, people.sara.id, asLink(`https://cdn.test/${nearbyToo}`));
    await file(brickId, people.sara.id, { chatKind: 'nearby', ...asLink(`https://cdn.test/${nearbyToo}`) });
    // Kept among what somebody was shown in a nearby chat
    await file(brickId, people.sara.id, asLink(`https://cdn.test/${shared}`));
    const item = await prisma.nearbySharedItem.create({ data: { userId: people.omar.id, itemKey: `k-${shared}`, kind: 'media', name: 'a.png', link: `https://cdn.test/${shared}`, senderName: 'Sara', sentAt: new Date() } });
    // A file the Brick only sent on may be somebody else's, wherever it is kept; a link to anywhere else has no id of ours
    await file(brickId, people.sara.id, { source: 'bot', ...asLink(`https://play.test/uploader/upload-file/${sentOn}`) });
    await file(brickId, people.sara.id, asLink('https://files.test/a.pdf'));

    await deleteFileRows({ botId: brickId, chatKind: 'dm' });
    expect(await listed()).toEqual([theirs, made, ownPath].sort());
    await prisma.nearbySharedItem.delete({ where: { id: item.id } });
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
    await prisma.botFile.deleteMany({ where: { botId: { in: [brickId, otherBrickId] } } });
  });

  it('lists a file a row the Brick only sent on still points at, and hands it out once that row is gone', async () => {
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
    const theirs = await file(brickId, people.sara.id);
    const linkedId = `${uploaderId(941)}.png`;
    await file(brickId, people.sara.id, asLink(`https://cdn.test/${linkedId}`));
    const pointing = [
      await file(brickId, people.sara.id, { source: 'bot', bucket: theirs.bucket, fileId: theirs.fileId }),
      await file(brickId, people.sara.id, { source: 'bot', ...asLink(`https://cdn.test/${linkedId}`) }),
    ];
    // Their own rows go first, and the ones that point at the files later: in one delete they would go together
    await deleteFileRows({ botId: brickId, source: 'person' });
    expect(await listed()).toEqual([]);
    await deleteFileRows({ id: { in: pointing.map((row) => row.id) } });
    expect(await listed()).toEqual([theirs.fileId, linkedId].sort());
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });

    const again = await file(brickId, people.sara.id);
    await file(brickId, people.sara.id, { source: 'bot', bucket: again.bucket, fileId: again.fileId });
    expect(await deleteFileRows({ botId: brickId })).toBe(2);
    expect(await listed()).toEqual([again.fileId]);
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
  });

  it('reads a backslash in a link a nearby list keeps as a browser does', async () => {
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
    const forgotten = await file(brickId, people.sara.id);
    await prisma.nearbySharedItem.create({ data: { userId: people.omar.id, itemKey: `k-slash-${forgotten.fileId}`, kind: 'media', name: 'a.png', link: `https://cdn.test\\${forgotten.fileId}`, senderName: 'Sara', sentAt: new Date() } });
    await deleteFileRows({ id: forgotten.id });
    expect(await listed()).toEqual([]);
    await prisma.nearbySharedItem.deleteMany({ where: { userId: people.omar.id } });
    expect(await listed()).toEqual([forgotten.fileId]);
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
  });

  const linkedNearby = (userId: string, key: string, link: string) =>
    prisma.nearbySharedItem.create({ data: { userId, itemKey: `k-${userId}-${key}`, kind: 'media', name: 'a.png', link, senderName: 'Sara', sentAt: new Date() } });

  it('is not held by a link somewhere else that ends in the same name, and is by every way of writing a link to the uploader', async () => {
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
    const forgotten = await file(brickId, people.sara.id);
    const id = forgotten.fileId!;
    const elsewhere = await file(otherBrickId, people.omar.id, asLink(`https://elsewhere.test/${id}`));
    const listedElsewhere = await linkedNearby(people.omar.id, 'elsewhere', `https://elsewhere.test/x/${id}?from=https://cdn.test/`);
    await deleteFileRows({ id: forgotten.id });
    expect(await listed()).toEqual([id]);
    // What is somewhere else stays as it was
    expect(await prisma.botFile.count({ where: { id: elsewhere.id } })).toBe(1);
    expect(await prisma.nearbySharedItem.count({ where: { id: listedElsewhere.id } })).toBe(1);
    const ours = await file(otherBrickId, people.omar.id, asLink(`https://cdn.test/${id}`));
    expect(await listed()).toEqual([]);
    await prisma.botFile.delete({ where: { id: ours.id } });
    const listedOurs = await linkedNearby(people.omar.id, 'ours', `HTTPS://CDN.test:443/${id}`);
    expect(await listed()).toEqual([]);
    await prisma.nearbySharedItem.delete({ where: { id: listedOurs.id } });
    // Other ways of writing it that still open the file
    for (const link of [`http://cdn.test/${id}`, `https://cdn.test.//${id}`, `http://play.test:80//uploader/upload-file/${id}`]) {
      const row = await linkedNearby(people.omar.id, 'written', link);
      expect(await listed()).toEqual([]);
      await prisma.nearbySharedItem.delete({ where: { id: row.id } });
    }
    // An address that is set but does not read as one: nobody can tell whose a link on it is
    const gens = process.env.S3_CDN_BOT_GENS_PUBLIC_URL;
    try {
      for (const broken of ['gens.test', 'gens.test:443/files']) {
        process.env.S3_CDN_BOT_GENS_PUBLIC_URL = broken;
        expect(await listed()).toEqual([]);
      }
    } finally {
      if (gens === undefined) delete process.env.S3_CDN_BOT_GENS_PUBLIC_URL;
      else process.env.S3_CDN_BOT_GENS_PUBLIC_URL = gens;
    }
    // Without the uploader's own address nobody can tell whose a link is: every one holds
    const uploader = process.env.UPLOADER_URL;
    delete process.env.UPLOADER_URL;
    try {
      expect(await listed()).toEqual([]);
    } finally {
      process.env.UPLOADER_URL = uploader;
    }
    expect(await listed()).toEqual([id]);
    await prisma.nearbySharedItem.deleteMany({ where: { userId: people.omar.id } });
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
  });

  it('waits for its turn longer than a transaction is given by default, for a person and for a refused add', async () => {
    const [mine, refused] = [await file(brickId, people.sara.id), await file(brickId, people.sara.id)];
    await prisma.botFile.delete({ where: { id: refused.id } });
    let holding = () => undefined as void;
    const held = new Promise<void>((resolve) => (holding = resolve));
    // Another delete that takes 6 seconds, as a large Forget may
    const other = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('bot-files-delete', 0))`;
        holding();
        await new Promise((resolve) => setTimeout(resolve, 6000));
      },
      { timeout: 20_000 },
    );
    await held;
    const [deleted] = await Promise.all([deleteSentFile(brickId, people.sara.id, mine.id), dropRefusedCopy(refused)]);
    expect(deleted).toBe(true);
    await other;
    await emptyTrash(people.sara.id);
    expect(await listed()).toEqual([mine.fileId, refused.fileId].sort());
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
  }, 30_000);

  it('looks at a batch at a time, so what still waits never keeps what can go from going, and adds go on beside it', async () => {
    await prisma.botFile.deleteMany({ where: { botId: { in: [brickId, otherBrickId] } } });
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
    // 1,200 that a file row still names, listed before the 3 that nothing names
    const idOf = (n: number) => `${uploaderId(500_000 + n)}.pdf`;
    const held = Array.from({ length: 1200 }, (_, n) => idOf(n));
    const free = [idOf(2000), idOf(2001), idOf(2002)];
    await prisma.botFile.createMany({
      data: held.map((fileId, n) => ({ botId: otherBrickId, number: 500_000 + n, ownerId: people.omar.id, source: 'person', kind: 'document', name: 'a.pdf', sizeBytes: 1, bucket: 'refs', fileId, chatKind: 'dm', chatRef: 'room-1', seenBy: [] })),
    });
    const at = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    await prisma.botFileRemoval.createMany({ data: held.map((fileId) => ({ botId: brickId, bucket: 'refs', fileId, turnAt: at(10) })) });
    await prisma.botFileRemoval.createMany({ data: free.map((fileId) => ({ botId: brickId, bucket: 'refs', fileId, turnAt: at(5) })) });
    const took: number[] = [];
    const handout = async () => {
      const started = Date.now();
      // A file is added while the handout runs, as the bot server does all day
      const [ids] = await Promise.all([listed(), prisma.$transaction((tx) => goingCopies(tx, [idOf(3000)]))]);
      took.push(Date.now() - started);
      return ids;
    };
    expect(await handout()).toEqual([]);
    expect(await handout()).toEqual([]);
    expect(await handout()).toEqual(free);
    // The bot server gives a request 10 seconds
    expect(Math.max(...took)).toBeLessThan(10_000);
    // Handed out and not confirmed: it comes again, in its turn
    expect([await handout(), await handout(), await handout()].flat().sort()).toEqual(free);
    await prisma.botFile.deleteMany({ where: { botId: otherBrickId } });
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
  }, 60_000);

  it('brings back a link kept many times once, so a much shared file does not lengthen the turn the handout takes', async () => {
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
    const fileId = `${uploaderId(600_000)}.pdf`;
    await prisma.nearbySharedItem.createMany({
      data: Array.from({ length: 1500 }, (_, n) => ({ userId: people.omar.id, itemKey: `k-many-${n}`, kind: 'file', name: 'a.pdf', link: `https://cdn.test/${fileId}?n=${n}#p${n}`, fileId: `refs/${fileId}`, senderName: 'Sara', sentAt: new Date() })),
    });
    await prisma.botFileRemoval.create({ data: { botId: brickId, bucket: 'refs', fileId, waitsForLists: true } });
    const returned: number[] = [];
    type Asked = { $queryRaw: (...args: unknown[]) => Promise<unknown[]> };
    const real = prisma.$transaction.bind(prisma) as unknown as (work: (tx: Asked) => Promise<unknown>, options?: unknown) => Promise<unknown>;
    const spy = jest.spyOn(prisma, '$transaction').mockImplementationOnce(((work: (tx: Asked) => Promise<unknown>, options?: unknown) =>
      real(
        (tx) =>
          work(
            new Proxy(tx, {
              get: (of, key) =>
                key !== '$queryRaw'
                  ? Reflect.get(of, key)
                  : async (...args: unknown[]) => {
                      const rows = await of.$queryRaw(...args);
                      returned.push(rows.length);
                      return rows;
                    },
            }),
          ),
        options,
      )) as never);
    expect(await listed()).toEqual([]);
    spy.mockRestore();
    // The one link and the one listed id
    expect(returned).toEqual([2]);
    await prisma.nearbySharedItem.deleteMany({ where: { userId: people.omar.id } });
    expect(await listed()).toEqual([fileId]);
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
  }, 30_000);

  it('writes nothing for what still waits when one handout sees all of it', async () => {
    const named = await file(otherBrickId, people.omar.id);
    const turnAt = new Date(Date.now() - 60_000);
    await prisma.botFileRemoval.create({ data: { botId: brickId, bucket: named.bucket!, fileId: named.fileId!, turnAt } });
    expect(await listed()).toEqual([]);
    expect((await prisma.botFileRemoval.findFirstOrThrow({ where: { botId: brickId } })).turnAt).toEqual(turnAt);
    // Its place is kept, and it goes as soon as nothing names it
    await prisma.botFile.delete({ where: { id: named.id } });
    expect(await listed()).toEqual([named.fileId]);
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
  });

  it('the release step for going back moves to the older table only what nothing names', async () => {
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
    await prisma.botFileRemovalEarlier.deleteMany({ where: { botId: brickId } });
    const free = await file(brickId, people.sara.id);
    const named = await file(brickId, people.sara.id);
    const listedNearby = await file(brickId, people.sara.id);
    for (const row of [free, named, listedNearby]) await deleteFileRows({ id: row.id });
    await file(otherBrickId, people.omar.id, { bucket: named.bucket, fileId: named.fileId });
    await keptNearby(people.omar.id, listedNearby.fileId!);
    // Any link that ends in its name holds a file here, on whatever host and however that host is written
    for (const [key, host] of [['ours', 'cdn.test'], ['written', 'c%64n.test'], ['elsewhere', 'elsewhere.test']]) {
      const linked = await file(brickId, people.sara.id);
      await deleteFileRows({ id: linked.id });
      await linkedNearby(people.omar.id, key, `https://${host}/${linked.fileId}`);
    }
    // What waits in Deleted files is not handed over either, kept there by its id or only by its link
    const [binned, binnedLink] = [await file(brickId, people.sara.id), await file(brickId, people.sara.id)];
    for (const row of [binned, binnedLink]) await deleteFileRows({ id: row.id });
    const bin = { ownerId: people.sara.id, botId: brickId, name: 'n.pdf', kind: 'document', sizeBytes: 1 };
    await prisma.driveTrash.create({ data: { ...bin, id: randomUUID(), bucket: binned.bucket, fileId: binned.fileId, row: {} } });
    await prisma.driveTrash.create({ data: { ...bin, id: randomUUID(), row: { url: `https://cdn.test/${binnedLink.fileId}?v=1` } } });
    const doc = readFileSync(path.join(__dirname, '../../docs/RELEASE-0.5.0-MIGRATIONS.md'), 'utf8');
    const block = doc.slice(doc.indexOf('<!-- hand-removals-back:start -->'), doc.indexOf('<!-- hand-removals-back:end -->'));
    const statements = block.slice(block.indexOf('```sql') + 6, block.lastIndexOf('```')).split(';').map((part) => part.trim()).filter((part) => part && part !== 'BEGIN' && part !== 'COMMIT');
    await prisma.$transaction(async (tx) => {
      for (const statement of statements) await tx.$executeRawUnsafe(statement);
    });
    expect((await prisma.botFileRemovalEarlier.findMany({ where: { botId: brickId } })).map((row) => row.fileId)).toEqual([free.fileId]);
    // Moved is as good as handed out: nothing may come to name it
    expect((await prisma.botFileRemoval.findFirstOrThrow({ where: { fileId: free.fileId! } })).handedAt).not.toBeNull();
    await prisma.botFileRemovalEarlier.deleteMany({ where: { botId: brickId } });
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
    await prisma.nearbySharedItem.deleteMany({ where: { userId: people.omar.id } });
    await prisma.driveTrash.deleteMany({ where: { botId: brickId } });
  });

  it('takes a linked copy when the person deletes it, and never one a nearby chat named by a link', async () => {
    const [mine, anybodys] = [911, 912].map((n) => `${uploaderId(n)}.pdf`);
    const direct = await file(brickId, people.sara.id, asLink(`https://cdn.test/${mine}`));
    const nearby = await file(brickId, people.sara.id, { chatKind: 'nearby', ...asLink(`https://cdn.test/${anybodys}`) });
    for (const row of [direct, nearby]) expect((await deleteFile(as('sara', `/api/bricks/${brickId}/files/${row.id}`, 'DELETE'), { params: Promise.resolve({ id: brickId, fileId: row.id }) })).status).toBeLessThan(300);
    await emptyTrash(people.sara.id);
    expect(await listed()).toEqual([mine]);
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
  });

  // Deletes it and clears Deleted files, which is when the uploader copy is asked for
  const press = async (row: { id: string }) => {
    expect((await deleteFile(as('sara', `/api/bricks/${brickId}/files/${row.id}`, 'DELETE'), { params: Promise.resolve({ id: brickId, fileId: row.id }) })).status).toBeLessThan(300);
    await emptyTrash(people.sara.id);
  };
  const keptNearby = (userId: string, fileId: string) =>
    prisma.nearbySharedItem.create({ data: { userId, itemKey: `k-${userId}-${fileId}`, kind: 'media', name: 'a.png', fileId: `refs/${fileId}`, senderName: 'Sara', sentAt: new Date() } });

  it('never takes a file another row holds under its real bucket, whatever bucket or link a row names it by', async () => {
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
    const victim = await file(otherBrickId, people.omar.id);
    const forged = await file(brickId, people.sara.id, { uploadProven: true, bucket: 'x', fileId: victim.fileId });
    const linked = await file(brickId, people.sara.id, { uploadProven: true, ...asLink(`https://cdn.test/x/${victim.fileId}`) });
    await press(forged);
    await press(linked);
    expect(await listed()).toEqual([]);
    await prisma.botFile.deleteMany({ where: { id: victim.id } });
  });

  it('takes a nearby file when the person deletes it only with proof that they uploaded it, whoever was shown it, and leaves it while another file row names it', async () => {
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
    const unproven = await file(brickId, people.sara.id, { chatKind: 'nearby' });
    const proven = await file(brickId, people.sara.id, { chatKind: 'nearby', uploadProven: true });
    const elsewhere = await file(brickId, people.sara.id, { chatKind: 'nearby', uploadProven: true });
    const other = await file(otherBrickId, people.sara.id, { chatKind: 'nearby', uploadProven: true, bucket: elsewhere.bucket, fileId: elsewhere.fileId });
    // Lists of what was shared nearby, theirs or somebody else's, do not keep what they delete
    await keptNearby(people.sara.id, proven.fileId!);
    await keptNearby(people.omar.id, proven.fileId!);
    for (const row of [unproven, proven, elsewhere]) await press(row);
    expect(await listed()).toEqual([proven.fileId]);
    // The other row goes in a way that lists nothing: the file they deleted is handed out then
    await prisma.botFile.deleteMany({ where: { id: other.id } });
    expect(await listed()).toEqual([proven.fileId, elsewhere.fileId].sort());
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
    await prisma.nearbySharedItem.deleteMany({ where: { userId: { in: [people.sara.id, people.omar.id] } } });
  });

  it('the migration marks what people sent nearby before the column, and nothing else', async () => {
    const sql = readFileSync(path.join(__dirname, '../../prisma/migrations/20261224090000_bot_file_upload_proven/migration.sql'), 'utf8');
    const before = [
      await file(brickId, people.sara.id, { chatKind: 'nearby' }),
      await file(brickId, people.sara.id),
      await file(brickId, people.sara.id, { chatKind: 'nearby', source: 'bot' }),
      // Only a link is kept: the release before never removed it
      await file(brickId, people.sara.id, { chatKind: 'nearby', ...asLink(`https://cdn.test/${uploaderId(931)}.pdf`) }),
    ];
    await prisma.$executeRawUnsafe(sql.slice(sql.indexOf('UPDATE ')));
    const rows = await prisma.botFile.findMany({ where: { id: { in: before.map((row) => row.id) } }, orderBy: { number: 'asc' } });
    expect(rows.map((row) => row.uploadProven)).toEqual([true, false, false, false]);
  });

  it('holds a file listed by itself while a list of what was shared nearby names it, until the person asks for it', async () => {
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
    const forgotten = await file(brickId, people.sara.id);
    await deleteFileRows({ id: forgotten.id });
    expect(await listed()).toEqual([forgotten.fileId]);
    // Somebody's list comes to name it before the bot server has asked
    await keptNearby(people.omar.id, forgotten.fileId!);
    expect(await listed()).toEqual([]);
    await prisma.nearbySharedItem.deleteMany({ where: { userId: people.omar.id } });
    expect(await listed()).toEqual([forgotten.fileId]);
    await keptNearby(people.omar.id, forgotten.fileId!);
    await press(await file(brickId, people.sara.id, { bucket: forgotten.bucket, fileId: forgotten.fileId }));
    expect(await listed()).toEqual([forgotten.fileId]);
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
    await prisma.nearbySharedItem.deleteMany({ where: { userId: people.omar.id } });
  });

  it('lists a linked file only when the link starts at the uploader', async () => {
    const [elsewhere, lookalike, inPath, ours] = [921, 922, 923, 924].map((n) => `${uploaderId(n)}.pdf`);
    for (const url of [`https://elsewhere.test/${elsewhere}`, `https://cdn.test.elsewhere.test/${lookalike}`, `https://elsewhere.test/https://cdn.test/${inPath}`, `https://cdn.test/${ours}`]) await press(await file(brickId, people.sara.id, asLink(url)));
    await dropRefusedCopy({ botId: brickId, bucket: null, fileId: null, url: `https://elsewhere.test/${elsewhere}`, source: 'person', chatKind: 'dm', uploadProven: true });
    expect(await listed()).toEqual([ours]);
  });

  it('reads the uploader address and the link the same way, however they are written', () => {
    const id = `${uploaderId(925)}.pdf`;
    const [uploader, cdn] = [process.env.UPLOADER_URL, process.env.S3_CDN_USER_REFS_PUBLIC_URL];
    process.env.S3_CDN_USER_REFS_PUBLIC_URL = 'https://CDN.test:443/refs';
    try {
      expect(linkedFileId(`https://CDN.test:443/refs/${id}`)).toBe(id);
      expect(linkedFileId(`https://cdn.test/refs/../other/${id}`)).toBeNull();
      expect(linkedFileId(`https://play.test/uploader/upload-file/${id}`)).toBe(id);
      expect(linkedFileId(`https://play.test/uploader-of-others/${id}`)).toBeNull();
    } finally {
      process.env.UPLOADER_URL = uploader;
      process.env.S3_CDN_USER_REFS_PUBLIC_URL = cdn;
    }
  });

  // The release before hands the bot server every row of its own table, so nothing that may have to wait is put there
  it('lists into a table of its own, and hands out what the release before listed as that release did', async () => {
    const held = await file(brickId, people.sara.id);
    const other = await file(otherBrickId, people.omar.id, { bucket: held.bucket, fileId: held.fileId });
    await press(held);
    expect(await prisma.botFileRemovalEarlier.count({ where: { botId: brickId } })).toBe(0);
    expect(await listed()).toEqual([]);
    const earlier = await prisma.botFileRemovalEarlier.create({ data: { botId: brickId, bucket: other.bucket!, fileId: other.fileId! } });
    const handed = await pendingFileRemovals(brickId);
    expect(handed.map((row) => row.id)).toEqual([earlier.id]);
    expect(await confirmFileRemovals([earlier.id])).toBe(1);
    expect(await prisma.botFileRemovalEarlier.count({ where: { botId: brickId } })).toBe(0);
    expect(await prisma.botFileRemoval.count({ where: { botId: brickId } })).toBe(1);
  });

  it('lists a forgotten file a nearby list already names, to leave once that list is gone', async () => {
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
    const forgotten = await file(brickId, people.sara.id);
    await keptNearby(people.omar.id, forgotten.fileId!);
    await deleteFileRows({ id: forgotten.id });
    expect(await listed()).toEqual([]);
    await prisma.nearbySharedItem.deleteMany({ where: { userId: people.omar.id } });
    expect(await listed()).toEqual([forgotten.fileId]);
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
  });

  it('forgets nothing when the files cannot be taken out, and everything when they can', async () => {
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
    // Forget is for a room bot that hides its conversations
    const universe = await prisma.universe.create({ data: { slug: `forget-${tag}`, name: 'Forget', ownerId: people.sara.id, isPublic: false } });
    const world = await prisma.world.create({ data: { universeId: universe.id, slug: 'hq', name: 'HQ' } });
    const room = await prisma.room.create({ data: { worldId: world.id, slug: 'lobby', name: 'Lobby' } });
    const botId = (await prisma.bot.create({ data: { roomId: room.id, name: 'Melody', createdById: people.sara.id, hideConversations: true } })).id;
    const memory = await prisma.botsMemory.create({ data: { botId, userUuid: people.sara.uuid, userId: people.sara.id, userName: 'Sara' } });
    const kept = await file(botId, people.sara.id, { personRef: people.sara.uuid });
    const state = async () => [
      await prisma.botMemoryForget.count({ where: { botId } }),
      await prisma.botsMemory.count({ where: { botId } }),
      await prisma.botFile.count({ where: { botId } }),
    ];
    const press = async (body: unknown) => {
      session.mockResolvedValue({ id: people.sara.id, email: `sara-${tag}@example.test`, isSuperAdmin: false });
      const request = new NextRequest(`http://localhost/api/bots/${botId}/forget`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return (await forget(request, { params: Promise.resolve({ id: botId }) })).status;
    };
    // The last step, listing the stored file, fails in the database
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION refuse_removal() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER refuse_removal BEFORE INSERT ON "bot_file_removal_queue" FOR EACH ROW EXECUTE FUNCTION refuse_removal()`);
    try {
      for (const body of [{ memoryId: memory.id }, { everyone: true }]) {
        expect(await press(body)).toBe(500);
        expect(await state()).toEqual([0, 1, 1]);
      }
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER refuse_removal ON "bot_file_removal_queue"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION refuse_removal()`);
    }
    expect(await press({ memoryId: memory.id })).toBe(200);
    // One mark for each id their account is kept by: their own, and the code made from their address
    expect(await state()).toEqual([2, 0, 0]);
    expect((await prisma.botMemoryForget.findMany({ where: { botId } })).map((row) => row.userUuid).sort()).toEqual([people.sara.uuid, storedPlayerId(`sara-${tag}@example.test`)].sort());
    expect((await pendingFileRemovals(botId)).map((row) => row.fileId)).toEqual([kept.fileId]);
    await prisma.botMemoryForget.deleteMany({ where: { botId } });
    await prisma.botFileRemoval.deleteMany({ where: { botId } });
    await prisma.bot.delete({ where: { id: botId } });
    await prisma.universe.delete({ where: { id: universe.id } });
  });

  it('forgets the matching Deleted files for good, and no one else’s', async () => {
    const universe = await prisma.universe.create({ data: { slug: `forget-bin-${tag}`, name: 'Bin', ownerId: people.sara.id, isPublic: false } });
    const world = await prisma.world.create({ data: { universeId: universe.id, slug: 'hq', name: 'HQ' } });
    const room = await prisma.room.create({ data: { worldId: world.id, slug: 'lobby', name: 'Lobby' } });
    const botId = (await prisma.bot.create({ data: { roomId: room.id, name: 'Melody', createdById: people.sara.id, hideConversations: true } })).id;
    const guest = `guest-${tag}`;
    const remember = (userUuid: string, userId: string | null) => prisma.botsMemory.create({ data: { botId, userUuid, userId, userName: 'x' } });
    const bin = (ownerId: string, seenBy: string[]) =>
      prisma.driveTrash.create({ data: { id: randomUUID(), ownerId, botId, name: 'n.pdf', kind: 'document', sizeBytes: 1, row: { seenBy } } });
    const left = async () => (await prisma.driveTrash.findMany({ where: { botId }, select: { id: true, row: true } })).map((entry) => [entry.id, (entry.row as { seenBy: string[] }).seenBy]).sort();
    const press = async (body: unknown) => {
      session.mockResolvedValue({ id: people.sara.id, email: `sara-${tag}@example.test`, isSuperAdmin: false });
      const request = new NextRequest(`http://localhost/api/bots/${botId}/forget`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return (await forget(request, { params: Promise.resolve({ id: botId }) })).status;
    };
    try {
      const omars = await bin(people.omar.id, [guest]);
      // A row with no account is forgotten as that name: an account's deleted files stay, without the name
      const unnamed = await remember(guest, null);
      expect(await press({ memoryId: unnamed.id })).toBe(200);
      expect(await left()).toEqual([[omars.id, []]]);
      // A picked account: its own deleted files of this Brick go, another's stay
      await bin(people.sara.id, []);
      const account = await remember(people.sara.uuid, people.sara.id);
      expect(await press({ memoryId: account.id })).toBe(200);
      expect(await left()).toEqual([[omars.id, []]]);
      await bin(people.sara.id, []);
      expect(await press({ everyone: true })).toBe(200);
      expect(await left()).toEqual([]);
    } finally {
      await prisma.botMemoryForget.deleteMany({ where: { botId } });
      await prisma.botFileRemoval.deleteMany({ where: { botId } });
      await prisma.bot.delete({ where: { id: botId } });
      await prisma.universe.delete({ where: { id: universe.id } });
    }
  });

  it('keeps a stored file the uploader still holds for Deleted files when its other row is deleted', async () => {
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
    const kept = await file(brickId, people.sara.id);
    const entry = await prisma.driveTrash.create({ data: { id: randomUUID(), ownerId: people.sara.id, botId: otherBrickId, name: 'n.pdf', kind: 'document', sizeBytes: 1, bucket: 'refs', fileId: kept.fileId, row: {} } });
    expect(await deleteFileRows({ id: kept.id })).toBe(1);
    expect((await pendingFileRemovals(brickId)).map((row) => row.fileId)).toEqual([]);
    await prisma.driveTrash.delete({ where: { id: entry.id } });
    expect((await pendingFileRemovals(brickId)).map((row) => row.fileId)).toEqual([kept.fileId]);
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
  });

  it('holds up no other Brick’s files while a Forget of one person waits for that person', async () => {
    const universe = await prisma.universe.create({ data: { slug: `forget-waits-${tag}`, name: 'Waits', ownerId: people.sara.id, isPublic: false } });
    const world = await prisma.world.create({ data: { universeId: universe.id, slug: 'hq', name: 'HQ' } });
    const room = await prisma.room.create({ data: { worldId: world.id, slug: 'lobby', name: 'Lobby' } });
    const botId = (await prisma.bot.create({ data: { roomId: room.id, name: 'Melody', createdById: people.sara.id, hideConversations: true } })).id;
    const memory = await prisma.botsMemory.create({ data: { botId, userUuid: people.sara.uuid, userId: people.sara.id, userName: 'Sara' } });
    await file(otherBrickId, people.sara.id);
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    let letGo = () => undefined as void;
    const held = new Promise<void>((resolve) => (letGo = resolve));
    let taken = () => undefined as void;
    const locked = new Promise<void>((resolve) => (taken = resolve));
    // Something of this person's is under way: the lock every save of theirs takes is held
    const holder = prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`bots_memory:${botId}:${people.sara.uuid}`}))`;
      taken();
      await held;
    }, { timeout: 30_000 });
    try {
      // Nothing competes for the lock before it is held
      await Promise.race([locked, holder]);
      session.mockResolvedValue({ id: people.sara.id, email: `sara-${tag}@example.test`, isSuperAdmin: false });
      const request = new NextRequest(`http://localhost/api/bots/${botId}/forget`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ memoryId: memory.id }) });
      const press = forget(request, { params: Promise.resolve({ id: botId }) });
      for (let tries = 0; ; tries++) {
        const [row] = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
        if (row.n > 0) break;
        if (tries > 100) throw new Error('the Forget did not wait');
        await pause(20);
      }
      const other = await Promise.race([deleteFileRows({ botId: otherBrickId }).then(() => 'done'), pause(3000).then(() => 'held up')]);
      expect(other).toBe('done');
      letGo();
      expect((await press).status).toBe(200);
    } finally {
      letGo();
      await holder;
      await prisma.botMemoryForget.deleteMany({ where: { botId } });
      await prisma.bot.delete({ where: { id: botId } });
      await prisma.universe.delete({ where: { id: universe.id } });
    }
  });

  it('keeps someone who was there once, however their id was sent', async () => {
    const address = `there-${tag}@example.test`;
    const added = await addFile({ botId: brickId, person: { signedIn: true, identifier: people.sara.uuid }, chat: { kind: 'nearby', ref: 'room-1' }, others: [` ${address} `, storedPlayerId(address)], name: 'notes.txt', source: 'person', kind: 'file', store: { url: `https://example.test/${randomUUID()}` } } as unknown as Parameters<typeof addFile>[0]);
    const row = await prisma.botFile.findFirstOrThrow({ where: { botId: brickId, number: Number(added.file.ref.slice(1)) } });
    expect(row.seenBy).toEqual([people.sara.uuid, storedPlayerId(address)]);
  });

  it('starts a delete over when the database ended it as the loser of a deadlock', async () => {
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
    const kept = await file(brickId, people.sara.id);
    // Once only: a sequence keeps its count when the rest is undone
    await prisma.$executeRawUnsafe(`CREATE SEQUENCE lose_once`);
    await prisma.$executeRawUnsafe(`CREATE FUNCTION lose_once() RETURNS trigger AS $$ BEGIN IF nextval('lose_once') = 1 THEN RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER lose_once BEFORE INSERT ON "bot_file_removal_queue" FOR EACH ROW EXECUTE FUNCTION lose_once()`);
    try {
      expect(await deleteFileRows({ id: kept.id })).toBe(1);
      expect(await listed()).toEqual([kept.fileId]);
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER lose_once ON "bot_file_removal_queue"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION lose_once()`);
      await prisma.$executeRawUnsafe(`DROP SEQUENCE lose_once`);
      await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
    }
  });

  it('moves earlier files to the saved id without waiting for one somebody else holds', async () => {
    const email = `sara-${tag}@example.test`;
    const [held, free] = [await file(brickId, people.sara.id, { personRef: email }), await file(brickId, people.sara.id, { personRef: email })];
    const refs = async () => (await prisma.botFile.findMany({ where: { id: { in: [held.id, free.id] } }, select: { id: true, personRef: true } })).filter((row) => row.personRef === email).map((row) => row.id);
    const gate = () => passBotGate({ botId: brickId, person: { signedIn: true, identifier: email }, chat: { kind: 'dm', ref: 'dm-1' } });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT 1 FROM "bot_files" WHERE "id" = ${held.id} FOR UPDATE`;
      await gate();
      expect(await refs()).toEqual([held.id]);
    });
    await gate();
    expect(await refs()).toEqual([]);
    await prisma.botFile.deleteMany({ where: { id: { in: [held.id, free.id] } } });
  });

  it('holds nothing of the Brick while a file being added waits for a delete', async () => {
    let added: Promise<unknown> | undefined;
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('bot-files-delete', 0))`;
      added = addFile({ botId: brickId, person: { signedIn: true, identifier: people.sara.uuid }, chat: { kind: 'dm', ref: 'dm-1' }, name: 'waits.txt', source: 'person', kind: 'document', store: { bucket: 'refs', fileId: `${randomUUID()}.txt` } });
      for (let tries = 0, waits = 0; waits === 0; tries++) {
        if (tries === 100) throw new Error('nothing waited');
        await new Promise((resolve) => setTimeout(resolve, 20));
        [{ n: waits }] = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
      }
      await tx.$executeRaw`SELECT 1 FROM "bots" WHERE "id" = ${brickId} FOR UPDATE NOWAIT`;
    }, { timeout: 30_000 });
    expect(await added).toMatchObject({ file: { name: 'waits.txt' } });
    await prisma.botFile.deleteMany({ where: { botId: brickId, name: 'waits.txt' } });
  });

  // Each side stands still in the database, where the other can overtake it, for as long as the test likes
  it.each([
    ['one person', 'INSERT'],
    ['everyone', 'INSERT'],
    ['one person', 'DELETE'],
    ['everyone', 'DELETE'],
  ])('a Forget of %s and a file added meanwhile never miss each other, the one stopped at its %s', async (whom, step) => {
    const universe = await prisma.universe.create({ data: { slug: `late-${whom === 'everyone' ? 'all' : 'one'}-${step.toLowerCase()}-${tag}`, name: 'Late', ownerId: people.sara.id, isPublic: false } });
    const world = await prisma.world.create({ data: { universeId: universe.id, slug: 'hq', name: 'HQ' } });
    const room = await prisma.room.create({ data: { worldId: world.id, slug: 'lobby', name: 'Lobby' } });
    const botId = (await prisma.bot.create({ data: { roomId: room.id, name: 'Melody', createdById: people.sara.id, hideConversations: true } })).id;
    const memory = await prisma.botsMemory.create({ data: { botId, userUuid: people.sara.uuid, userId: people.sara.id, userName: 'Sara' } });
    const add = () =>
      addFile({ botId, person: { signedIn: true, identifier: people.sara.uuid }, chat: { kind: 'dm', ref: 'dm-1' }, name: 'notes.txt', source: 'person', kind: 'file', store: { url: `https://example.test/${Math.random()}` } } as unknown as Parameters<typeof addFile>[0]).then(
        (added) => added.file.ref,
        (error) => error.code as string,
      );
    const press = async () => {
      session.mockResolvedValue({ id: people.sara.id, email: `sara-${tag}@example.test`, isSuperAdmin: false });
      const body = whom === 'everyone' ? { everyone: true } : { memoryId: memory.id };
      const request = new NextRequest(`http://localhost/api/bots/${botId}/forget`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return (await forget(request, { params: Promise.resolve({ id: botId }) })).status;
    };
    /** The bot server says it dropped the person: nothing is left that names the Forget. */
    const reported = () => prisma.botMemoryForget.deleteMany({ where: { botId } });
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const waiting = async () => {
      for (let tries = 0; tries < 100; tries++) {
        const [row] = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND objid = 424242 AND NOT granted`;
        if (row.n > 0) return;
        await pause(20);
      }
      throw new Error('nothing stood still');
    };

    const before = await add();
    expect(before).toMatch(/^f/);
    await prisma.$executeRawUnsafe(`CREATE FUNCTION stand_still() RETURNS trigger AS $$ BEGIN PERFORM pg_advisory_xact_lock_shared(424242); RETURN COALESCE(NEW, OLD); END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER stand_still BEFORE ${step} ON "bot_files" FOR EACH ROW EXECUTE FUNCTION stand_still()`);
    let letGo = () => undefined as void;
    const held = new Promise<void>((resolve) => (letGo = resolve));
    let taken = () => undefined as void;
    const locked = new Promise<void>((resolve) => (taken = resolve));
    const holder = prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(424242)`;
      taken();
      await held;
    }, { timeout: 30_000 });
    try {
      // Nothing competes for the lock before it is held
      await Promise.race([locked, holder]);
      const [first, second] = step === 'INSERT' ? [add, press] : [press, add];
      const one = first();
      await waiting();
      // The other one has all the time it wants. If it gets to its end, the bot server reports the Forget too
      const other = second().then(async (result) => {
        if (step === 'INSERT') await reported();
        return result;
      });
      await Promise.race([other, pause(700)]);
      letGo();
      expect(step === 'INSERT' ? await other : await one).toBe(200);
      await Promise.all([one, other]);
    } finally {
      letGo();
      await holder;
      await prisma.$executeRawUnsafe(`DROP TRIGGER stand_still ON "bot_files"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION stand_still()`);
    }
    // Whatever the one who added it was told
    expect(await prisma.botFile.count({ where: { botId } })).toBe(0);
    // And one sent after it was reported is kept
    await reported();
    expect(await add()).toMatch(/^f/);
    expect(await prisma.botFile.count({ where: { botId } })).toBe(1);
    await prisma.botFile.deleteMany({ where: { botId } });
    await prisma.botFileRemoval.deleteMany({ where: { botId } });
    await prisma.bot.delete({ where: { id: botId } });
    await prisma.universe.delete({ where: { id: universe.id } });
  });

  it('leaves a nearby file in the uploader when a row is forgotten, proof or not', async () => {
    await prisma.botFileRemoval.deleteMany({ where: { botId: brickId } });
    const proven = await file(brickId, people.sara.id, { chatKind: 'nearby', uploadProven: true });
    await deleteFileRows({ id: proven.id });
    expect(await listed()).toEqual([]);
  });

});
