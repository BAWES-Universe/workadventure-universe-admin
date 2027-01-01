/**
 * What becomes of pictures and of a file's origin when things move or meet, against a real database. Runs only with ROLES_DB_TEST=yes
 * and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest --runInBand __tests__/api/version-previews-db.test.ts
 */
import { createHash, randomUUID } from 'node:crypto';
import { previewKey } from '@/lib/artifact-picture';
import { deleteSentFile } from '@/lib/brick-files';
import { restoreFile } from '@/lib/drive-trash';
import { changeArtifact, editVersionPicture, publishArtifact, restoreVersion, setArtifactDiscover, setSharing, type Context, type Viewer } from '@/lib/artifact-service';
import type { ArtifactFiles } from '@/lib/artifact-storage';
import { prisma } from '@/lib/db';
import { acceptCheckResult } from '@/lib/discover';
import { previewFile } from '@/lib/file-preview';
import { backfillPreviews, claimPreview, finishPreview, METHOD } from '@/lib/preview-queue';
import { startPreviews } from '@/lib/version-previews';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@/lib/bot-access', () => ({ checkBotAccess: jest.fn(async () => ({ allowed: true, code: 'allowed', reason: null })) }));
jest.mock('@/lib/bot-privacy', () => ({ ...jest.requireActual('@/lib/bot-privacy'), loadBotPrivacy: jest.fn(async () => ({ universeHides: false, choice: 'follow', hidden: false })) }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);

const bucket = new Map<string, string>();
/** What the bucket answers for a key it is asked to copy, in place of copying it. */
const refuses = new Map<string, Error>();
let whileStoring: (() => Promise<unknown>) | null = null;
const named = (name: string) => Object.assign(new Error('the bucket says no'), { name });
const files: ArtifactFiles = {
  async put(key, body) {
    bucket.set(key, typeof body === 'string' ? body : Buffer.from(body).toString());
    const then = whileStoring;
    whileStoring = null;
    if (then) await then();
  },
  async get(key) {
    return bucket.get(key) ?? '';
  },
  async etag(key) {
    if (!bucket.has(key)) throw named('NotFound');
    return key;
  },
  async read(key) {
    return new TextEncoder().encode(bucket.get(key) ?? '');
  },
  async copy(from, to) {
    const no = [...refuses].find(([key]) => key === from)?.[1];
    if (no) throw no;
    if (!bucket.has(from)) throw named('NoSuchKey');
    bucket.set(to, bucket.get(from)!);
  },
  async remove(keys) {
    keys.forEach((key) => bucket.delete(key));
  },
  urlFor: (key) => `https://bucket.test/${key}`,
};
const ctx = (): Context => ({ files, now: new Date() });

run('pictures and origins, in a real database', () => {
  const before = { orbit: process.env.NEXT_PUBLIC_API_URL, pictures: process.env.ARTIFACT_PICTURES_URL, converter: process.env.FILE_CONVERTER_URL };
  let owner: { id: string; uuid: string };
  const viewer = (): Viewer => ({ person: { signedIn: true, identifier: owner.uuid, name: 'Sara' }, inChat: false });
  const bots: string[] = [];
  const artifacts: string[] = [];

  beforeAll(async () => {
    process.env.NEXT_PUBLIC_API_URL = 'https://orbit.example.test';
    owner = await prisma.user.create({ data: { uuid: `sara-${tag}`, email: `sara-${tag}@example.test`, name: 'Sara' } });
    for (const n of [1, 2]) bots.push((await prisma.bot.create({ data: { ownerId: owner.id, name: `Brick ${n}` } })).id);
  });
  beforeEach(() => {
    refuses.clear();
    whileStoring = null;
  });
  afterAll(async () => {
    const timers = globalThis as { universePreviews?: ReturnType<typeof setInterval> };
    clearInterval(timers.universePreviews);
    delete timers.universePreviews;
    await prisma.artifact.deleteMany({ where: { id: { in: artifacts } } });
    await prisma.previewJob.deleteMany({ where: { owner: owner.id } });
    await prisma.universe.deleteMany({ where: { ownerId: owner.id } });
    await prisma.user.deleteMany({ where: { id: owner.id } });
    for (const [key, value] of [['NEXT_PUBLIC_API_URL', before.orbit], ['ARTIFACT_PICTURES_URL', before.pictures], ['FILE_CONVERTER_URL', before.converter]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await prisma.$disconnect();
  });

  /** A shared page with one version, its pictures in the bucket and its still finished. */
  async function page(slots: string[], extra: { choice?: string; blank?: boolean; line?: string; lineEdited?: boolean } = {}) {
    const id = randomUUID();
    artifacts.push(id);
    const fileKey = `artifacts/${id}/v1-${randomUUID().slice(0, 8)}/index.html`;
    const pictures = Object.fromEntries(slots.map((slot) => [slot, previewKey(fileKey, slot)]));
    bucket.set(fileKey, '<p>one</p>');
    for (const key of Object.values(pictures)) bucket.set(key, 'picture');
    await prisma.artifact.create({
      data: { id, ownerId: owner.id, makerBotId: bots[0], makerName: 'Brick', title: 'Quest board', kind: 'page', chatKind: 'dm', chatRef: 'dm-1', openScope: 'link', versions: { create: { number: 1, title: 'Quest board', fileKey, sizeBytes: 10, pictures, ...extra } } },
    });
    await prisma.previewJob.updateMany({ where: { target: (await version(id)).id }, data: { state: 'done', tries: 2 } });
    return { id, pictures };
  }
  const version = (artifactId: string, number = 1) => prisma.artifactVersion.findUniqueOrThrow({ where: { artifactId_number: { artifactId, number } } });
  const still = async (target: string) => prisma.previewJob.findUnique({ where: { target_kind_method: { target, kind: 'still', method: METHOD } } });
  const change = (artifactId: string, more: object = {}) =>
    changeArtifact({ artifactId, botId: bots[0], person: viewer().person, chat: { kind: 'dm', ref: 'dm-1' }, content: '<p>two</p>', ...more } as Parameters<typeof changeArtifact>[0], ctx());

  describe('a page that moves', () => {
    it('stays where it is while the bucket will not copy the owner’s own picture, and that picture stays too', async () => {
      const { id, pictures } = await page(['card', 'link', 'owncard', 'ownlink'], { choice: 'own' });
      const was = await version(id);
      const keys = [...bucket.keys()].sort();
      refuses.set(pictures.owncard, named('SlowDown'));
      await expect(setSharing(id, viewer(), { openScope: 'me' }, ctx())).rejects.toThrow('the bucket says no');
      expect(await version(id)).toEqual(was);
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id } })).openScope).toBe('link');
      expect([...bucket.keys()].sort()).toEqual(keys);
      expect(await prisma.artifactRetiredFile.count({ where: { key: { in: Object.values(pictures) } } })).toBe(0);

      refuses.clear();
      await setSharing(id, viewer(), { openScope: 'me' }, ctx());
      const now = await version(id);
      expect(now.choice).toBe('own');
      expect(bucket.get((now.pictures as Record<string, string>).owncard)).toBe('picture');
    });

    it('still becomes Just you when that picture has really gone, and shows the automatic one', async () => {
      const { id, pictures } = await page(['card', 'link', 'owncard', 'ownlink'], { choice: 'own' });
      bucket.delete(pictures.ownlink);
      await setSharing(id, viewer(), { openScope: 'me' }, ctx());
      const now = await version(id);
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id } })).openScope).toBe('me');
      expect(now.choice).toBe('auto');
      expect(Object.keys(now.pictures as object).sort()).toEqual(['card', 'link']);
      // Nothing of it is left behind: neither the half that was there nor its copy
      const left = [...bucket.keys()].filter((key) => key.startsWith(`artifacts/${id}/`));
      expect(left.sort()).toEqual([now.fileKey, ...Object.values(now.pictures as Record<string, string>)].sort());
      expect(await still(now.id)).toMatchObject({ state: 'done' });
    });

    it('asks for a drawn picture again when it could not come along', async () => {
      const { id, pictures } = await page(['card', 'link']);
      refuses.set(pictures.card, named('SlowDown'));
      await setSharing(id, viewer(), { openScope: 'me' }, ctx());
      const now = await version(id);
      expect(Object.keys(now.pictures as object)).toEqual(['link']);
      expect(await still(now.id)).toMatchObject({ state: 'waiting', tries: 0, lease: null });
    });
  });

  describe('the owner’s line', () => {
    it.each(['change', 'restore'])('is kept when it is saved while a %s is being stored', async (kind) => {
      const { id } = await page(['card', 'link'], { line: 'Old line' });
      let latest = 1;
      if (kind === 'restore') latest = (await change(id)).artifact.version;
      whileStoring = () => editVersionPicture(id, latest, viewer(), { line: 'Typed just now' }, ctx());
      if (kind === 'restore') await restoreVersion(id, 1, viewer(), ctx());
      else await change(id, { line: 'From the Brick' });
      expect(await version(id, latest + 1)).toMatchObject({ line: 'Typed just now', lineEdited: true });
    });

    it('draws a card made of words again, and leaves a real picture alone', async () => {
      const [words, picture] = [await page(['card', 'link'], { blank: true, line: 'Old' }), await page(['card', 'link'], { line: 'Old' })];
      for (const { id, pictures } of [words, picture]) {
        const seen = await editVersionPicture(id, 1, viewer(), { line: 'New' }, ctx());
        // The old one is shown until the new one is there
        expect(seen.pictures.card).toContain(pictures.card);
      }
      expect(await still((await version(words.id)).id)).toMatchObject({ state: 'waiting', tries: 0 });
      expect(await still((await version(picture.id)).id)).toMatchObject({ state: 'done' });
    });

    it('is checked again when it was mended while the page was off Discover', async () => {
      const { id } = await page(['card', 'link'], { line: 'Not allowed' });
      await setArtifactDiscover(id, viewer(), { on: true }, ctx());
      await publishArtifact(id, viewer(), { version: 1 }, ctx());
      const listing = () => prisma.discoverListing.findFirstOrThrow({ where: { item: { artifactId: id } } });
      const one = await listing();
      await acceptCheckResult({ listingId: one.id, epoch: one.epoch, outcome: { kind: 'needs_changes', reason: 'policy' } }, new Date(Date.now() + 1000));
      await setArtifactDiscover(id, viewer(), { on: false }, ctx());
      // Off and on alone asks nothing
      await setArtifactDiscover(id, viewer(), { on: true }, ctx());
      expect(await listing()).toMatchObject({ state: 'needs_changes', epoch: one.epoch });
      await setArtifactDiscover(id, viewer(), { on: false }, ctx());
      await editVersionPicture(id, 1, viewer(), { line: 'Fine now' }, ctx());
      expect(await listing()).toMatchObject({ state: 'off', heldReason: null });
      await setArtifactDiscover(id, viewer(), { on: true }, ctx());
      expect(await listing()).toMatchObject({ state: 'checking', epoch: one.epoch + 1 });
    });

    it('does not stop a change when the owner’s own picture is no longer in the bucket', async () => {
      const { id, pictures } = await page(['card', 'link', 'owncard', 'ownlink'], { choice: 'own' });
      bucket.delete(pictures.owncard);
      await change(id);
      expect(await version(id, 2)).toMatchObject({ choice: 'auto', pictures: {} });
    });
  });

  it('a team copy that is put back gets its picture after all', async () => {
    const universe = await prisma.universe.create({ data: { name: 'Studio', slug: `studio-${tag}`, ownerId: owner.id } });
    const item = await prisma.libraryItem.create({
      data: {
        universeId: universe.id, title: 'Menu', kind: 'page', makerBotId: bots[0], makerName: 'Brick', addedById: owner.id, addedByName: 'Sara', withdrawnAt: new Date(),
        versions: { create: { number: 1, title: 'Menu', addedById: owner.id, addedByName: 'Sara', fileKey: `library/${universe.id}/${tag}/v1/index.html`, sizeBytes: 10 } },
      },
      include: { versions: true },
    });
    const target = item.versions[0].id;
    await prisma.previewJob.deleteMany({ where: { target: { not: target } } });
    expect(await still(target)).toMatchObject({ state: 'waiting' });
    process.env.ARTIFACT_PICTURES_URL = 'http://pictures.test';
    startPreviews();
    const until = Date.now() + 8000;
    while ((await still(target)) && Date.now() < until) await new Promise((done) => setTimeout(done, 100));
    const timers = globalThis as { universePreviews?: ReturnType<typeof setInterval>; previewWorkers?: number };
    clearInterval(timers.universePreviews);
    delete timers.universePreviews;
    // A worker still busy holds this owner's turn, and the next test could not have it
    await prisma.previewJob.deleteMany({ where: { target: { not: target } } });
    while (timers.previewWorkers && Date.now() < until + 8000) await new Promise((done) => setTimeout(done, 100));
    expect(timers.previewWorkers).toBe(0);
    expect(await still(target)).toBeNull();
    await backfillPreviews();
    expect(await still(target)).toBeNull();
    await prisma.libraryItem.update({ where: { id: item.id }, data: { withdrawnAt: null } });
    await backfillPreviews();
    expect(await still(target)).toMatchObject({ state: 'waiting' });
  }, 20000);

  it('a try that was overtaken by a new ask cannot finish it', async () => {
    const { id } = await page(['card', 'link'], { blank: true, line: 'Old' });
    const target = (await version(id)).id;
    await prisma.previewJob.updateMany({ where: { target }, data: { state: 'waiting', tries: 0 } });
    const job = await claimPreview('still', target);
    expect(job?.target).toBe(target);
    await editVersionPicture(id, 1, viewer(), { line: 'New' }, ctx());
    await finishPreview(job!, true);
    expect(await still(target)).toMatchObject({ state: 'waiting', tries: 0 });
  });

  describe('a file from an encrypted chat', () => {
    let number = 0;
    const file = (data: object, bot = bots[0]) =>
      prisma.botFile.create({ data: { botId: bot, number: ++number, ownerId: owner.id, source: 'person', kind: 'document', name: 'notes.rtf', chatKind: 'dm', chatRef: 'dm-1', ...data } });
    const marked = async (id: string) => (await prisma.botFile.findUniqueOrThrow({ where: { id } })).fromEncryptedChat;
    afterEach(async () => {
      await prisma.botFile.deleteMany({ where: { ownerId: owner.id } });
      await prisma.driveTrash.deleteMany({ where: { ownerId: owner.id } });
    });

    it('marks the copies that were there first, however each one names the file, and copies of copies', async () => {
      const id = randomUUID();
      const digest = 'a'.repeat(64);
      const byId = await file({ bucket: 'one', fileId: `${id}.rtf` });
      const byLink = await file({ url: `https://files.example.test/user-refs/${id}.rtf?v=2`, sha256: digest }, bots[1]);
      const sameWords = await file({ bucket: 'one', fileId: randomUUID(), sha256: digest });
      const other = await file({ url: 'https://elsewhere.example.test/a/notes.rtf' });
      const empty = await file({ bucket: '', fileId: '', url: '' });
      const encrypted = await file({ bucket: 'one', fileId: `${id}.rtf`, fromEncryptedChat: true }, bots[1]);
      for (const row of [byId, byLink, sameWords, encrypted]) expect(await marked(row.id)).toBe(true);
      await file({ url: 'https://another.example.test/b/notes.rtf', bucket: '', fileId: '', fromEncryptedChat: true });
      for (const row of [other, empty]) expect(await marked(row.id)).toBe(false);
    });

    it('keeps the mark through Deleted files: for a copy written later, and for a copy that waits there', async () => {
      const trash = (row: Record<string, unknown>) =>
        prisma.driveTrash.create({ data: { id: randomUUID(), ownerId: owner.id, botId: bots[0], name: 'notes.rtf', kind: 'document', row: row as object } });
      const flag = async (id: string) => ((await prisma.driveTrash.findUniqueOrThrow({ where: { id } })).row as { fromEncryptedChat: boolean }).fromEncryptedChat;
      // The marked file is already in Deleted files when its copy is written, under each way of naming it
      const id = randomUUID();
      await trash({ fromEncryptedChat: true, bucket: 'one', fileId: `${id}.rtf`, url: null, sha256: 'c'.repeat(64) });
      const byId = await file({ bucket: 'one', fileId: `${id}.rtf` });
      const byLink = await file({ url: `https://files.example.test/user-refs/${id}.rtf` }, bots[1]);
      const byWords = await file({ bucket: 'two', fileId: randomUUID(), sha256: 'c'.repeat(64) });
      const other = await file({ bucket: 'one', fileId: randomUUID() });
      for (const row of [byId, byLink, byWords]) expect(await marked(row.id)).toBe(true);
      expect(await marked(other.id)).toBe(false);
      // A copy waiting in Deleted files takes the mark from a file marked afterwards, so it comes back marked
      const later = randomUUID();
      const waiting = await trash({ fromEncryptedChat: false, bucket: 'one', fileId: `${later}.rtf`, url: null, sha256: null });
      const unrelated = await trash({ fromEncryptedChat: false, bucket: 'one', fileId: randomUUID(), url: null, sha256: null });
      await file({ bucket: 'one', fileId: `${later}.rtf`, fromEncryptedChat: true });
      expect(await flag(waiting.id)).toBe(true);
      expect(await flag(unrelated.id)).toBe(false);
    });

    it('walks the mark from one entry of Deleted files to another that no kept row reaches', async () => {
      const trash = (row: Record<string, unknown>) =>
        prisma.driveTrash.create({ data: { id: randomUUID(), ownerId: owner.id, botId: bots[0], name: 'notes.rtf', kind: 'document', row: row as object } });
      const flag = async (id: string) => ((await prisma.driveTrash.findUniqueOrThrow({ where: { id } })).row as { fromEncryptedChat: boolean }).fromEncryptedChat;
      const url = (name: string) => `https://files.example.test/b/${name}.rtf`;
      // The new marked file names only the first entry; the second is the same link without the fingerprint
      const first = await trash({ fromEncryptedChat: false, url: url('one'), sha256: 'd'.repeat(64) });
      const second = await trash({ fromEncryptedChat: false, url: url('one'), sha256: null });
      const other = await trash({ fromEncryptedChat: false, url: url('other'), sha256: null });
      await file({ sha256: 'd'.repeat(64), fromEncryptedChat: true });
      expect([await flag(first.id), await flag(second.id), await flag(other.id)]).toEqual([true, true, false]);
      // And what was marked before this was here, by the statement the migration ends with
      const old = await trash({ fromEncryptedChat: true, url: url('old'), sha256: 'e'.repeat(64) });
      const behind = await trash({ fromEncryptedChat: false, url: url('later'), sha256: 'e'.repeat(64) });
      const further = await trash({ fromEncryptedChat: false, url: url('later'), sha256: null });
      const kept = await file({ url: url('later') });
      expect(await flag(behind.id)).toBe(false);
      await prisma.$executeRaw`SELECT spread_trash_mark(owner_id, array_agg(id))::text FROM drive_trash WHERE id = ${old.id} GROUP BY owner_id`;
      expect([await flag(behind.id), await flag(further.id), await flag(other.id)]).toEqual([true, true, false]);
      expect(await marked(kept.id)).toBe(true);
    });

    /** Holds a transaction open after `first`, until the returned call lets it finish. */
    const held = async (first: (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => Promise<unknown>) => {
      let release = () => {};
      let ready = () => {};
      const gate = new Promise<void>((done) => { release = done; });
      const started = new Promise<void>((done) => { ready = done; });
      const finished = prisma.$transaction(async (tx) => { await first(tx); ready(); await gate; }, { timeout: 20_000 });
      await started;
      return () => { release(); return finished; };
    };
    const pause = () => new Promise((done) => setTimeout(done, 400));

    it('takes along a mark that is on its way while the file is being deleted', async () => {
      const store = { bucket: 'one', fileId: `${randomUUID()}.rtf` };
      const row = await file(store);
      const finish = await held((tx) =>
        tx.botFile.create({ data: { botId: bots[1], number: 900, ownerId: owner.id, source: 'person', kind: 'document', name: 'notes.rtf', chatKind: 'dm', chatRef: 'dm-1', fromEncryptedChat: true, ...store } }));
      const deleting = deleteSentFile(bots[0], owner.id, row.id);
      await pause();
      await finish();
      expect(await deleting).toBe(true);
      expect(((await prisma.driveTrash.findUniqueOrThrow({ where: { id: row.id } })).row as { fromEncryptedChat: boolean }).fromEncryptedChat).toBe(true);
    });

    it('restores in the same order as a mark is passed on: the owner’s turn before the entry’s lock', async () => {
      const row = await file({ bucket: 'one', fileId: `${randomUUID()}.rtf` });
      await deleteSentFile(bots[0], owner.id, row.id);
      const finish = await held((tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('file-origin:' || ${owner.id}, 0))`);
      const restoring = restoreFile(owner.id, row.id);
      await pause();
      // While the restore waits its turn it holds no lock on the entry, so whoever has the turn can mark it
      const free = await prisma.$queryRaw`SELECT "id" FROM "drive_trash" WHERE "id" = ${row.id} FOR UPDATE NOWAIT`.then(() => true, () => false);
      await finish();
      expect(await restoring).toBe(true);
      expect(free).toBe(true);
    });

    it('marks both of two copies written at the same moment', async () => {
      for (let round = 0; round < 15; round++) {
        const store = { bucket: 'one', fileId: `${randomUUID()}.rtf` };
        const rows = await Promise.all([file(store), file({ ...store, fromEncryptedChat: true }, bots[1])]);
        for (const row of rows) expect(await marked(row.id)).toBe(true);
      }
    });

    it('is never drawn here while its fingerprint is missing, also from Deleted files; a known other file still is', async () => {
      process.env.FILE_CONVERTER_URL = 'http://test:local@converter.test';
      const ask = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('down'));
      const data = Buffer.from('{\\rtf1 words}');
      const digest = createHash('sha256').update(data).digest('hex');
      const send = () => previewFile(owner.id, { data, format: 'rtf', driveId: null, digest }, new AbortController().signal);
      try {
        const row = await file({ bucket: 'one', fileId: randomUUID(), sizeBytes: 999, fromEncryptedChat: true });
        await send();
        expect(ask).not.toHaveBeenCalled();
        await prisma.botFile.update({ where: { id: row.id }, data: { sha256: digest } });
        await send();
        expect(ask).not.toHaveBeenCalled();
        await prisma.botFile.delete({ where: { id: row.id } });
        for (const sha256 of [null, digest]) {
          const kept = await prisma.driveTrash.create({ data: { id: randomUUID(), ownerId: owner.id, botId: bots[0], name: 'notes.rtf', kind: 'document', row: { fromEncryptedChat: true, sha256 } } });
          await send();
          expect(ask).not.toHaveBeenCalled();
          await prisma.driveTrash.delete({ where: { id: kept.id } });
        }
        await file({ bucket: 'one', fileId: randomUUID(), sha256: 'b'.repeat(64), fromEncryptedChat: true });
        await send();
        expect(ask).toHaveBeenCalledTimes(1);
      } finally {
        ask.mockRestore();
      }
    });
  });
});
