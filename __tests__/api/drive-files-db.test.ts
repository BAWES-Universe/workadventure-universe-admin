/**
 * The Drive's one list of files (new Drive, slice 1), against a real database: a mixed set of 200 files (sent, made and
 * computer results) comes back in the right order with no repeats or gaps, the totals match, another person's files never
 * appear, the filters narrow it, and the artifacts of one Brick count the same as the row on its Files. Runs only with
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/drive-files-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));

import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { createBrick } from '@/lib/brick-create';
import { listBrickFiles } from '@/lib/brick-files';
import { getServerLimits, saveServerLimits } from '@/lib/bot-limits';
import { listOwned } from '@/lib/artifact-service';
import { listDriveFiles, timeZoneOf, type DriveList, type DriveListFile, type DriveListQuery } from '@/lib/drive-files';
import { GET as files } from '@/app/api/bricks/drive/files/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const session = getSessionUser as jest.Mock;
const tag = randomUUID().slice(0, 8);
const people: Record<string, { id: string; uuid: string; email: string }> = {};
type Who = 'sara' | 'omar' | 'root';
let scout = '';
let nora = '';
let gone = '';
let omars = '';
const NOW = new Date('2026-12-31T12:00:00.000Z');
const HOUR = 3_600_000;
let number = 0;

function signIn(who: Who | null) {
  session.mockResolvedValue(who ? { id: people[who].id, uuid: people[who].uuid, email: people[who].email, name: who, tags: [], isSuperAdmin: who === 'root' } : null);
}

function chatFile(botId: string, ownerId: string, name: string, at: Date, extra: Record<string, unknown> = {}) {
  number += 1;
  return prisma.botFile.create({
    data: { botId, number, ownerId, source: 'person', kind: 'document', name, sizeBytes: 1000, bucket: 'refs', fileId: `${randomUUID()}.pdf`, chatKind: 'dm', chatRef: 'room-1', seenBy: [], createdAt: at, ...extra },
  });
}

/** A result a computer kept, with its ledger row unless it is a code job's. Its id is the one the list gives. */
async function result(botId: string, ownerId: string, name: string, at: Date, extra: { bytes?: number; contentType?: string; ledger?: boolean } = {}) {
  const bytes = extra.bytes ?? 500;
  const contentType = extra.contentType ?? 'application/octet-stream';
  const owned = await prisma.ownedResult.create({
    data: { ownerId, sourceKind: extra.ledger === false ? 'code_job' : 'computer_job', sourceId: randomUUID(), makerBotId: botId, makerName: 'Scout', name, contentType, sizeBytes: bytes, sha256: 'a'.repeat(64), storageKey: randomUUID(), createdAt: at },
  });
  if (extra.ledger === false) return owned.id;
  const row = await prisma.computerJobFile.create({
    data: { botId, ownerId, makerName: 'Scout', jobTitle: 'A job', name, path: `Outputs/${owned.id}/${name}`, modifiedAt: at, bytes, mimeType: contentType, resultId: owned.id, createdAt: at },
  });
  return row.id;
}

async function list(who: Who, query: DriveListQuery = {}): Promise<DriveList> {
  const page = await listDriveFiles(people[who].id, query, NOW);
  if (!page) throw new Error('refused');
  return page;
}

/** Every page of one question, in order. */
async function everything(who: Who, query: DriveListQuery = {}) {
  const found: DriveListFile[] = [];
  const totals = new Set<number>();
  let cursor: string | null = null;
  do {
    const page: DriveList = await list(who, { ...query, cursor });
    found.push(...page.files);
    totals.add(page.total);
    cursor = page.nextCursor;
  } while (cursor);
  return { found, totals: [...totals] };
}

run('the Drive’s one list of files', () => {
  let findableBefore = 0;
  const expected: { id: string; at: number; name: string; size: number }[] = [];

  beforeAll(async () => {
    for (const who of ['sara', 'omar', 'root']) {
      const user = await prisma.user.create({ data: { uuid: randomUUID(), email: `${who}-files-${tag}@example.test`, name: who, isGuest: false } });
      people[who] = { id: user.id, uuid: user.uuid, email: user.email as string };
    }
    scout = (await createBrick({ ownerId: people.sara.id, name: `Scout ${tag}` })).id;
    nora = (await createBrick({ ownerId: people.sara.id, name: `Nora ${tag}` })).id;
    gone = (await createBrick({ ownerId: people.sara.id, name: `Gone ${tag}` })).id;
    omars = (await createBrick({ ownerId: people.omar.id, name: `Omar's ${tag}` })).id;
    findableBefore = (await getServerLimits()).files.findable;
    await saveServerLimits({ files: { findable: 0 } }, people.root.id);

    // 200 files, mixed. Every other pair shares its moment, so only the id keeps their places
    const person = people.sara.id;
    for (let i = 0; i < 200; i += 1) {
      const at = new Date(NOW.getTime() - Math.floor(i / 2) * HOUR);
      const bot = i % 3 === 0 ? nora : scout;
      const size = (i % 7) * 100 + 1;
      const name = `${String.fromCharCode(97 + (i % 26))}-file.pdf`;
      let id: string;
      if (i % 5 === 0) id = await result(bot, person, `${i}-${name}`, at, { bytes: size });
      else id = (await chatFile(bot, person, i % 4 === 1 ? name : `${i}-${name}`, at, { sizeBytes: size, source: i % 2 === 0 ? 'bot' : 'person' })).id;
      expected.push({ id, at: at.getTime(), name: i % 5 !== 0 && i % 4 === 1 ? name : `${i}-${name}`, size });
    }
    // Somebody else's, and what Sara sent somebody else's Brick: neither is in her Drive
    await chatFile(omars, people.omar.id, 'omar-secret.pdf', NOW);
    await result(omars, people.omar.id, 'omar-result.pdf', NOW);
    await chatFile(omars, person, 'sent-to-omars.pdf', NOW);
    // Gone from the Drive: expired, or nowhere to open it
    await chatFile(scout, person, 'expired.pdf', NOW, { expiresAt: new Date(NOW.getTime() - HOUR) });
    await chatFile(scout, person, 'nowhere.pdf', NOW, { bucket: null, fileId: null });
  });

  afterAll(async () => {
    await saveServerLimits({ files: { findable: findableBefore } }, people.root.id);
    const owners = Object.values(people).map((p) => p.id);
    await prisma.computerJobFile.deleteMany({ where: { ownerId: { in: owners } } });
    await prisma.ownedResult.deleteMany({ where: { ownerId: { in: owners } } });
    await prisma.artifact.deleteMany({ where: { ownerId: { in: owners } } });
    await prisma.bot.deleteMany({ where: { ownerId: { in: owners } } });
    await prisma.user.deleteMany({ where: { id: { in: owners } } });
    await prisma.$disconnect();
  });

  it('pages 200 mixed files newest first, with no repeat or gap, and the exact total', async () => {
    const first = await list('sara');
    expect(first.files).toHaveLength(50);
    expect(first.all).toBe(200);
    expect(first.total).toBe(200);
    expect(first.olderHidden).toBe(false);
    const { found, totals } = await everything('sara');
    expect(totals).toEqual([200]);
    const order = [...expected].sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1)).map((one) => one.id);
    expect(found.map((file) => file.id)).toEqual(order);
    expect(found.every((file) => (file.source === 'computer' ? file.store === undefined : Boolean(file.store)))).toBe(true);
  });

  it('pages by name and by size with no repeat or gap, ties included', async () => {
    const byName = await everything('sara', { sort: 'name', limit: 7 });
    expect(new Set(byName.found.map((file) => file.id)).size).toBe(200);
    expect(byName.found).toHaveLength(200);
    const bySize = await everything('sara', { sort: 'size', limit: 7 });
    expect(new Set(bySize.found.map((file) => file.id)).size).toBe(200);
    const sizes = bySize.found.map((file) => file.sizeBytes as number);
    expect(sizes).toEqual([...sizes].sort((a, b) => b - a));
    // A place in one order means nothing in another
    const cursor = (await list('sara', { sort: 'name', limit: 1 })).nextCursor;
    expect(await listDriveFiles(people.sara.id, { sort: 'size', cursor }, NOW)).toBeNull();
    expect(await listDriveFiles(people.sara.id, { cursor: 'bm9wZQ' }, NOW)).toBeNull();
  });

  it('keeps a file’s place when one before it is deleted', async () => {
    const first = await list('sara', { limit: 10 });
    const next = await list('sara', { limit: 10, cursor: first.nextCursor });
    const removed = await prisma.botFile.findFirstOrThrow({ where: { id: { in: first.files.map((file) => file.id) } } });
    await prisma.botFile.delete({ where: { id: removed.id } });
    try {
      expect((await list('sara', { limit: 10, cursor: first.nextCursor })).files.map((file) => file.id)).toEqual(next.files.map((file) => file.id));
    } finally {
      await prisma.botFile.create({ data: removed });
    }
  });

  it('shows only the person’s own', async () => {
    const theirs = await everything('omar');
    expect(theirs.found.map((file) => file.name).sort()).toEqual(['omar-result.pdf', 'omar-secret.pdf']);
    const mine = (await everything('sara')).found.map((file) => file.name);
    expect(mine.some((name) => name.startsWith('omar') || name === 'sent-to-omars.pdf')).toBe(false);
    expect((await list('sara', { botId: omars })).total).toBe(0);
    signIn(null);
    expect((await files(new NextRequest('http://localhost/api/bricks/drive/files'))).status).toBe(401);
    signIn('sara');
    const answer = await files(new NextRequest(`http://localhost/api/bricks/drive/files?brick=${nora}&from=sent&limit=5`));
    expect(answer.status).toBe(200);
    const page = (await answer.json()) as DriveList;
    expect(page.files).toHaveLength(5);
    expect(page.files.every((file) => file.botId === nora && file.from === 'you')).toBe(true);
    for (const bad of ['type=movies', 'from=friends', 'date=2026-13', 'sort=random', 'tz=%2B03:00', 'cursor=!!']) {
      expect((await files(new NextRequest(`http://localhost/api/bricks/drive/files?${bad}`))).status).toBe(400);
    }
  });

  it('filters by type, sender, Brick, name and date, and counts what each would give', async () => {
    const person = people.sara.id;
    const added = [
      await chatFile(gone, person, 'Holiday.JPG', new Date('2026-10-15T10:00:00Z'), { kind: 'image' }),
      // A voice note is often a .webm: the chat's own word for it comes first
      await chatFile(gone, person, 'note.webm', new Date('2026-10-15T10:00:00Z'), { kind: 'audio' }),
      await chatFile(gone, person, 'numbers.xlsx', new Date('2026-10-15T10:00:00Z')),
      await chatFile(gone, person, 'site.zip', new Date('2026-10-15T10:00:00Z'), { kind: 'other' }),
      await chatFile(gone, person, 'thing', new Date('2026-10-15T10:00:00Z'), { kind: 'other' }),
      // Late on the 30th in UTC, already the 31st in Kuwait
      await chatFile(gone, person, 'late_100%.py', new Date('2026-12-30T22:00:00Z'), { source: 'bot' }),
    ].map((file) => file.id);
    const code = await result(gone, person, 'run.csv', new Date('2026-11-02T00:00:00Z'), { ledger: false });
    const video = await result(gone, person, 'clip', new Date('2026-11-02T00:00:00Z'), { contentType: 'video/mp4' });
    try {
      const all = await list('sara', { botId: gone });
      expect(all.total).toBe(8);
      expect(all.all).toBe(208);
      expect(all.types).toEqual({ pictures: 1, audio: 1, sheets: 2, zip: 1, other: 1, code: 1, videos: 1 });
      expect(all.months).toEqual(['2026-12', '2026-11', '2026-10']);
      expect((await list('sara', { botId: gone, type: 'sheets' })).files.map((file) => file.name).sort()).toEqual(['numbers.xlsx', 'run.csv']);
      // The other types are still offered while one is picked
      expect(Object.keys((await list('sara', { botId: gone, type: 'sheets' })).types ?? {})).toHaveLength(7);
      expect((await list('sara', { botId: gone, from: 'made' })).total).toBe(3);
      expect((await list('sara', { botId: gone, from: 'sent' })).total).toBe(5);
      expect((await list('sara', { botId: gone, date: '2026-10' })).total).toBe(5);
      expect((await list('sara', { botId: gone, date: '30d' })).total).toBe(1);
      expect((await list('sara', { botId: gone, date: 'today', timeZone: 'Asia/Kuwait' })).total).toBe(1);
      expect((await list('sara', { botId: gone, date: 'today', timeZone: 'UTC' })).total).toBe(0);
      expect((await list('sara', { botId: gone, date: '7d' })).total).toBe(1);
      // % and _ are characters of a name, never wildcards
      expect((await list('sara', { botId: gone, search: '100%' })).files.map((file) => file.name)).toEqual(['late_100%.py']);
      expect((await list('sara', { botId: gone, search: '%' })).total).toBe(1);
      expect((await list('sara', { botId: gone, search: 'holiday' })).total).toBe(1);

      // A deleted Brick's chat files go with it; the results the person keeps stay
      await prisma.bot.update({ where: { id: gone }, data: { deletedAt: new Date(), goneAt: new Date(), enabled: false, enabledBeforeDelete: true } });
      expect((await list('sara', { botId: gone })).files.map((file) => file.name).sort()).toEqual(['clip', 'run.csv']);
      expect((await list('sara')).total).toBe(202);
    } finally {
      await prisma.bot.update({ where: { id: gone }, data: { deletedAt: null, goneAt: null, enabled: true, enabledBeforeDelete: null } });
      await prisma.botFile.deleteMany({ where: { id: { in: added } } });
      await prisma.computerJobFile.deleteMany({ where: { id: video } });
      await prisma.ownedResult.deleteMany({ where: { ownerId: person, id: { in: [code] } } });
      await prisma.ownedResult.deleteMany({ where: { ownerId: person, name: 'clip' } });
    }
  });

  it('says older files are hidden when the days files stay findable cut them off', async () => {
    const old = await chatFile(nora, people.sara.id, 'last-year.pdf', new Date(NOW.getTime() - 400 * 24 * HOUR));
    try {
      expect((await list('sara', { botId: nora })).olderHidden).toBe(false);
      await saveServerLimits({ files: { findable: 30 } }, people.root.id);
      const page = await list('sara', { botId: nora });
      expect(page.olderHidden).toBe(true);
      expect((await everything('sara', { botId: nora })).found.map((file) => file.id)).not.toContain(old.id);
      expect(page.total).toBe(67);
      // Nothing old matches this question, so it is everything
      expect((await list('sara', { botId: nora, type: 'audio' })).olderHidden).toBe(false);
      expect((await list('sara', { botId: scout })).olderHidden).toBe(false);
    } finally {
      await saveServerLimits({ files: { findable: 0 } }, people.root.id);
      await prisma.botFile.delete({ where: { id: old.id } });
    }
  });

  it('counts one Brick’s artifacts the same as the row on its Files, and filters by kind', async () => {
    const make = (botId: string, ownerId: string, kind: string, expiresAt: Date | null = null) =>
      prisma.artifact.create({ data: { ownerId, makerBotId: botId, makerName: 'Scout', title: `${kind} ${randomUUID().slice(0, 4)}`, kind, expiresAt } });
    const person = people.sara.id;
    for (let i = 0; i < 9; i += 1) await make(scout, person, i < 2 ? 'app' : 'page');
    await make(scout, person, 'page', new Date(Date.now() - HOUR));
    await make(nora, person, 'page');
    await make(omars, people.omar.id, 'page');
    const row = (await listBrickFiles(scout, person, (await getServerLimits()).files)).made.artifacts;
    expect(row).toBe(9);
    expect((await listOwned(person, 0, { botId: scout })).total).toBe(row);
    expect((await listOwned(person, 0, { botId: scout, kind: 'app' })).total).toBe(2);
    expect((await listOwned(person)).total).toBe(10);
    expect((await listOwned(person, 0, { botId: omars })).total).toBe(0);
  });

  it('reads a time zone by its name only', () => {
    expect(timeZoneOf(null)).toBe('UTC');
    expect(timeZoneOf('Asia/Kuwait')).toBe('Asia/Kuwait');
    expect(timeZoneOf('America/Argentina/Buenos_Aires')).toBe('America/Argentina/Buenos_Aires');
    for (const bad of ['+03:00', 'Mars/Olympus', "UTC'; DROP", 'a'.repeat(80)]) expect(timeZoneOf(bad)).toBeNull();
  });
});
