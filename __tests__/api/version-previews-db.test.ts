/**
 * What becomes of pictures and of a file's origin when things move or meet, against a real database. Runs only with ROLES_DB_TEST=yes
 * and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest --runInBand __tests__/api/version-previews-db.test.ts
 */
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import sharp from 'sharp';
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

// The workers use the app's own bucket: here the same one in memory
jest.mock('@/lib/artifact-storage', () => ({
  ...jest.requireActual('@/lib/artifact-storage'),
  artifactFiles: new Proxy({}, { get: (_, name) => files[name as keyof ArtifactFiles] }),
}));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);

const bucket = new Map<string, string>();
/** The pictures put in the bucket, as they came. */
const drawn = new Map<string, Uint8Array>();
/** What the bucket answers for a key it is asked to copy, in place of copying it. */
const refuses = new Map<string, Error>();
let whileStoring: (() => Promise<unknown>) | null = null;
const named = (name: string) => Object.assign(new Error('the bucket says no'), { name });
const files: ArtifactFiles = {
  async put(key, body) {
    bucket.set(key, typeof body === 'string' ? body : Buffer.from(body).toString());
    if (typeof body !== 'string') drawn.set(key, body);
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
    return drawn.get(key) ?? new TextEncoder().encode(bucket.get(key) ?? '');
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
  const workers = globalThis as { universePreviews?: ReturnType<typeof setInterval>; previewWorkers?: number };
  const until = async (done: () => Promise<boolean> | boolean, ms = 8000) => {
    for (const end = Date.now() + ms; !(await done()) && Date.now() < end; ) await new Promise((next) => setTimeout(next, 100));
  };
  /** The workers at this one target, with a picture service that is down until `up`. Whatever happens inside, nothing of it is left running. */
  async function working(target: string, inside: (service: { up: boolean; draws: boolean; empty?: string; asked: string[]; http: Server }) => Promise<void>, port = 0) {
    await prisma.previewJob.deleteMany({ where: { target: { not: target } } });
    const scene = '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="420"><rect width="400" height="420" fill="red"/></svg>';
    const picture = await sharp(Buffer.from(scene)).png().toBuffer();
    const nothing = await sharp({ create: { width: 800, height: 420, channels: 3, background: 'white' } }).png().toBuffer();
    const http = createServer((ask, answer) => {
      const draw = ask.method === 'POST';
      let sent = '';
      ask.on('data', (part) => (sent += part));
      ask.on('end', () => {
        if (draw) service.asked.push(sent);
        answer.writeHead(!service.up ? 503 : draw && !service.draws ? 500 : 200).end(!draw ? undefined : service.empty && sent.includes(service.empty) ? nothing : picture);
      });
    });
    const service = { up: false, draws: true, empty: undefined as string | undefined, asked: [] as string[], http };
    try {
      await once(http.listen(port, '127.0.0.1'), 'listening');
      process.env.ARTIFACT_PICTURES_URL = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
      startPreviews();
      await inside(service);
    } finally {
      clearInterval(workers.universePreviews);
      delete workers.universePreviews;
      try {
        // A worker still busy holds this owner's turn, and the next test could not have it
        await prisma.previewJob.deleteMany({ where: { target: { not: target } } });
        await until(() => !workers.previewWorkers);
      } finally {
        http.closeAllConnections();
        await new Promise((done) => http.close(done));
        if (before.pictures === undefined) delete process.env.ARTIFACT_PICTURES_URL;
        else process.env.ARTIFACT_PICTURES_URL = before.pictures;
      }
    }
    expect(workers.previewWorkers).toBe(0);
  }
  const now = (target: string) => prisma.previewJob.updateMany({ where: { target }, data: { state: 'waiting', tries: 0, notBefore: new Date() } });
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
    expect(await still(target)).toMatchObject({ state: 'waiting' });
    // Nothing to draw, so its job goes also while the picture service is down
    await working(target, () => until(async () => !(await still(target))));
    expect(await still(target)).toBeNull();
    await backfillPreviews();
    expect(await still(target)).toBeNull();
    await prisma.libraryItem.update({ where: { id: item.id }, data: { withdrawnAt: null } });
    await backfillPreviews();
    expect(await still(target)).toMatchObject({ state: 'waiting' });
  }, 20000);

  it('a page waits while the picture service is down, with no try spent, and gets its pictures once it is back', async () => {
    const { id, pictures: own } = await page(['owncard', 'ownlink'], { choice: 'own' });
    const target = (await version(id)).id;
    // Other tests' pages are caught up with too, so this one is told apart by its words
    const words = `Only ${id}`;
    bucket.set((await version(id)).fileKey, `<p>${words}</p>`);
    await now(target);
    await working(target, async (service) => {
      const postponed = async () => (await still(target))!.notBefore.getTime() > Date.now() + 5000;
      await until(postponed);
      expect(await postponed()).toBe(true);
      expect(await still(target)).toMatchObject({ state: 'waiting', tries: 0, lease: null, leaseUntil: null });
      expect((await version(id)).pictures).toEqual(own);
      expect(service.asked).toEqual([]);
      service.up = true;
      await now(target);
      await until(async () => (await still(target))!.state === 'done');
      expect(service.asked.filter((sent) => sent.includes(words))).toHaveLength(2);
    });
    expect(await still(target)).toMatchObject({ state: 'done', tries: 1 });
    // The cover the owner chose stays, beside the two that were drawn, each stored once
    const { pictures, blank, choice } = await version(id);
    expect({ blank, choice }).toEqual({ blank: false, choice: 'own' });
    expect(pictures).toEqual({ ...own, card: expect.any(String), link: expect.any(String) });
    const { card, link } = pictures as Record<string, string>;
    expect([...drawn.keys()].filter((key) => key.includes(id)).sort()).toEqual([card, link].sort());
    for (const key of [card, link]) expect((await sharp(drawn.get(key)!).metadata()).width).toBeGreaterThan(0);
  }, 30000);

  it('a page that cannot be drawn rests after two tries while the service is up', async () => {
    const { id } = await page([]);
    const target = (await version(id)).id;
    await now(target);
    await working(target, async (service) => {
      service.up = true;
      service.draws = false;
      await now(target);
      await until(async () => (await still(target))!.state === 'rest', 12000);
    });
    expect(await still(target)).toMatchObject({ state: 'rest', tries: 2 });
    expect((await version(id)).pictures).toEqual({});
  }, 30000);

  it('a page that is pictured again but not in time keeps its picture, and one that has only its title gets a new title', async () => {
    for (const [blank, slots] of [[false, ['card', 'link']], [false, ['card']], [true, ['card', 'link']]] as [boolean, string[]][]) {
      const { id, pictures } = await page(slots, { blank });
      if (!pictures.link) drawn.set(pictures.card, await sharp({ create: { width: 740, height: 444, channels: 3, background: 'red' } }).webp().toBuffer());
      const target = (await version(id)).id;
      // One colour all over is no picture either, so the last try ends in the title
      bucket.set((await version(id)).fileKey, `<p>Empty ${id}</p>`);
      await now(target);
      await working(target, async (service) => {
        service.up = true;
        service.empty = `Empty ${id}`;
        await now(target);
        await until(async () => (await still(target))!.state === 'done', 12000);
      });
      expect(await still(target)).toMatchObject({ state: 'done', tries: 2 });
      const after = await version(id);
      expect(after.blank).toBe(blank);
      if (blank) expect((after.pictures as Record<string, string>).card).not.toBe(pictures.card);
      else expect(after.pictures).toEqual({ ...pictures, link: expect.any(String) });
      if (pictures.link && !blank) expect(after.pictures).toEqual(pictures);
      if (!pictures.link) expect((await sharp(drawn.get((after.pictures as Record<string, string>).link)!).stats()).dominant.r).toBeGreaterThan(200);
    }
  }, 40000);

  it('leaves no worker, timer or listener behind when a check inside fails, or the service never starts', async () => {
    const target = (await version((await page([])).id)).id;
    const clean = () => {
      expect(workers.universePreviews).toBeUndefined();
      expect(workers.previewWorkers ?? 0).toBe(0);
      expect(process.env.ARTIFACT_PICTURES_URL).toBe(before.pictures);
    };
    let http: Server | undefined;
    const failing = working(target, async (service) => {
      http = service.http;
      expect(http.listening && Boolean(workers.universePreviews)).toBe(true);
      throw new Error('a check failed');
    });
    await expect(failing).rejects.toThrow('a check failed');
    expect(http!.listening).toBe(false);
    clean();
    const other = createServer();
    await once(other.listen(0, '127.0.0.1'), 'listening');
    const inside = jest.fn();
    try {
      await expect(working(target, inside, (other.address() as AddressInfo).port)).rejects.toThrow('EADDRINUSE');
    } finally {
      await new Promise((done) => other.close(done));
    }
    expect(inside).not.toHaveBeenCalled();
    clean();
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
