/**
 * What becomes of pictures and of a file's origin when things move or meet, against a real database. Runs only with ROLES_DB_TEST=yes
 * and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest --runInBand __tests__/api/version-previews-db.test.ts
 */
import { createHash, randomUUID } from 'node:crypto';
import { previewKey } from '@/lib/artifact-picture';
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

  describe('the Brick’s offered description', () => {
    const seen = async (id: string, number: number) => (await editVersionPicture(id, number, viewer(), {}, ctx())) as { line: string | null; suggestion?: string };
    const lines = async (id: string) =>
      (await prisma.artifactVersion.findMany({ where: { artifactId: id }, orderBy: { number: 'asc' } })).map((v) => v.line);

    it('replaces its own words, and is only offered beside the owner’s', async () => {
      const { id } = await page(['card', 'link'], { line: 'Fly over islands.' });
      await change(id, { line: 'Land on islands.' });
      expect(await version(id, 2)).toMatchObject({ line: 'Land on islands.', lineEdited: false, lineSuggestion: null });

      await editVersionPicture(id, 2, viewer(), { line: 'My words.' }, ctx());
      await change(id, { line: 'Land on ten islands.' });
      expect(await version(id, 3)).toMatchObject({ line: 'My words.', lineEdited: true, lineSuggestion: 'Land on ten islands.', lineSuggestionSeen: false });
      expect(await seen(id, 3)).toMatchObject({ line: 'My words.', suggestion: 'Land on ten islands.' });
      // Only its owner is told of it
      expect(await editVersionPicture(id, 3, viewer(), {}, ctx())).toHaveProperty('suggestion');
      // A later change with no new words keeps the offer
      await change(id);
      expect(await seen(id, 4)).toMatchObject({ suggestion: 'Land on ten islands.' });
    });

    it('is shown once, and the same words sent again are not a new offer', async () => {
      const { id } = await page(['card', 'link'], { line: 'My words.', lineEdited: true });
      await change(id, { line: 'Its words.' });
      await editVersionPicture(id, 2, viewer(), { seenSuggestion: 'Its words.' }, ctx());
      expect(await seen(id, 2)).not.toHaveProperty('suggestion');
      await change(id, { line: 'Its words.' });
      expect(await seen(id, 3)).not.toHaveProperty('suggestion');
      await change(id, { line: 'Other words.' });
      expect(await seen(id, 4)).toMatchObject({ suggestion: 'Other words.' });
    });

    it.each([false, true])('goes with the owner’s words to a restored version, seen: %s', async (acknowledged) => {
      const { id } = await page(['card', 'link'], { line: 'My words.', lineEdited: true });
      await change(id, { line: 'Its words.' });
      if (acknowledged) await editVersionPicture(id, 2, viewer(), { seenSuggestion: 'Its words.' }, ctx());
      await restoreVersion(id, 1, viewer(), ctx());
      expect(await version(id, 3)).toMatchObject({ line: 'My words.', lineSuggestion: 'Its words.', lineSuggestionSeen: acknowledged });
      await change(id, { line: 'Its words.' });
      expect(await version(id, 4)).toMatchObject({ lineSuggestion: 'Its words.', lineSuggestionSeen: acknowledged });
    });

    it('is marked seen on a version being saved at the same moment', async () => {
      const { id } = await page(['card', 'link'], { line: 'My words.', lineEdited: true });
      await change(id, { line: 'Its words.' });
      const latest = await version(id, 2);
      let saved: Promise<unknown> = Promise.resolve();
      // As a change saves: it moves the artifact on first, then writes the version with what it read
      await prisma.$transaction(async (tx) => {
        await tx.artifact.update({ where: { id }, data: { latestVersion: 3 } });
        saved = editVersionPicture(id, 2, viewer(), { seenSuggestion: 'Its words.' }, ctx());
        await new Promise((done) => setTimeout(done, 500));
        await tx.artifactVersion.create({ data: { ...latest, id: undefined, number: 3, fileKey: `${latest.fileKey}-3`, play: latest.play as object, media: latest.media as object, pictures: latest.pictures as object } });
      });
      await saved;
      expect(await version(id, 3)).toMatchObject({ lineSuggestion: 'Its words.', lineSuggestionSeen: true });
    });

    it('is taken with Use, and a cleared description stays cleared until then', async () => {
      const { id } = await page(['card', 'link'], { line: 'Fly over islands.' });
      await editVersionPicture(id, 1, viewer(), { line: null }, ctx());
      await change(id, { line: 'Land on islands.' });
      expect(await seen(id, 2)).toMatchObject({ line: null, suggestion: 'Land on islands.' });
      const used = await editVersionPicture(id, 2, viewer(), { line: 'Land on islands.' }, ctx());
      expect(used).toMatchObject({ line: 'Land on islands.' });
      expect(used).not.toHaveProperty('suggestion');
    });

    it('never brings replaced words back by publishing or restoring another version', async () => {
      const { id } = await page(['card', 'link'], { line: 'Old words.' });
      await publishArtifact(id, viewer(), { version: 1 }, ctx());
      await change(id, { line: 'Draft words.' });
      // Share shows the published version; its draft takes the owner's words too
      await editVersionPicture(id, 1, viewer(), { line: 'My words.' }, ctx());
      expect(await lines(id)).toEqual(['My words.', 'My words.']);
      await publishArtifact(id, viewer(), {}, ctx());
      await restoreVersion(id, 1, viewer(), ctx());
      expect(await lines(id)).toEqual(['My words.', 'My words.', 'My words.']);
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

  it('a picture still being drawn with the old words is asked for again, before it is known to be made of words', async () => {
    const { id } = await page(['card', 'link'], { line: 'Old' });
    await change(id);
    const target = (await version(id, 1)).id;
    await prisma.previewJob.updateMany({ where: { target }, data: { state: 'waiting', tries: 0 } });
    const job = await claimPreview('still', target);
    // The words are edited on the other version, and this one takes them
    await editVersionPicture(id, 2, viewer(), { line: 'New' }, ctx());
    await finishPreview(job!, true);
    expect(await still(target)).toMatchObject({ state: 'waiting', tries: 0, lease: null });
  });

  it('a card saved as words while the new words are being written is drawn again', async () => {
    const { id } = await page(['card', 'link'], { line: 'Old' });
    await change(id);
    const target = (await version(id, 1)).id;
    let edited: Promise<unknown> = Promise.resolve();
    // As a finished try saves: the card and that it is done land while the edit is under way
    await prisma.$transaction(async (tx) => {
      await tx.artifactVersion.update({ where: { id: target }, data: { blank: true } });
      await tx.previewJob.updateMany({ where: { target }, data: { state: 'done' } });
      edited = editVersionPicture(id, 2, viewer(), { line: 'New' }, ctx());
      await new Promise((done) => setTimeout(done, 500));
    });
    await edited;
    expect(await still(target)).toMatchObject({ state: 'waiting', tries: 0 });
  });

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
