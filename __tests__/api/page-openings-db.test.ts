/**
 * Opening a page before it is checked, end to end on a migrated throwaway database (ROLES_DB_TEST=yes, in band: it owns the
 * shared decision slot rows for the run). The object store, the page opener box and the model companies are fixtures.
 */
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { artifactFiles } from '@/lib/artifact-storage';
import { setOnDiscover } from '@/lib/discover';
import { clearAdapters } from '@/lib/decisions/adapters';
import { createConfigService } from '@/lib/decisions/config';
import { createEngine, type DecisionEngine } from '@/lib/decisions/engine';
import { FakeRoutes } from '@/lib/decisions/fake-provider';
import { createDecisionPass } from '@/lib/decisions/runner';
import { prismaDecisionStore as store } from '@/lib/decisions/store-prisma';
import { createDiscoverGate } from '@/lib/decisions/subject-gate';
import { OpenerError, type OpenAnswer, type OpenPage, type OpenRequest } from '@/lib/page-opener/client';
import { createPageStep, openingCounts, reopenAfterSettings } from '@/lib/page-opener/openings';
import { saveOpenerSettings } from '@/lib/page-opener/settings';
import type { DecisionSlotId } from '@/lib/decisions/types';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const id = randomUUID();
const files = new Map<string, Buffer>();
const sources = new Set<string>();
const items = new Set<string>();
let owner: string;

const GAME = '<canvas id="c"></canvas><script>document.body.append("Catch the star")</script>';
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02, 0xff, 0xd9]);
const answer = (change: Partial<OpenAnswer> = {}): OpenAnswer => ({
  status: 'loaded',
  pictures: (['load', 'later', 'after-tap', 'after-keys', 'phone'] as const).map((view) => ({ view, data: jpeg })),
  words: 'Catch the star', wordsCut: false, outside: 0, left: false, imagesGiven: 0, imagesShown: 0,
  refused: { popups: 0, dialogs: 0, downloads: 0 }, errors: 0, gaps: [], ...change,
});

async function page(body = GAME) {
  const key = randomUUID() + '/index.html';
  files.set(key, Buffer.from(body));
  const publishedAt = new Date();
  const { id: pageId } = await prisma.artifact.create({
    data: {
      ownerId: owner, makerBotId: id, makerName: 'Pico', title: 'Stars', kind: 'app', openScope: 'link',
      latestVersion: 1, publishedVersion: 1, publishedTitle: 'Stars', publishedAt,
      versions: { create: [{ number: 1, fileKey: key, publishedAt, sizeBytes: Buffer.byteLength(body) }] },
    },
  });
  sources.add(pageId);
  await setOnDiscover({ kind: 'artifact', id: pageId }, { on: true }, owner);
  const row = await prisma.discoverListing.findFirstOrThrow({ where: { item: { artifactId: pageId } } });
  items.add(row.itemId);
  const subject = 'l:' + row.id;
  return {
    pageId, row, subject,
    read: () => prisma.discoverListing.findUniqueOrThrow({ where: { id: row.id } }),
    opening: () => prisma.pageOpening.findFirst({ where: { subjectRef: subject } }),
  };
}

function world(open: OpenPage) {
  const gate = createDiscoverGate((verdict, tx) => engine.verifyHandOver(verdict, tx));
  const engine: DecisionEngine = createEngine({ store, gate, logger: { warn: () => undefined } });
  const config = createConfigService({ store, engine });
  const routes = new FakeRoutes();
  routes.register();
  let clock = 0;
  const pages = createPageStep({ open, now: () => new Date(Date.now() + clock) });
  const pass = createDecisionPass(engine, gate, { store, pages });
  async function live(model: string, slot: DecisionSlotId) {
    const revision = await config.save(slot, { providerId: id, protocol: 'decision', model, policyVersion: 'v1' }, owner);
    await config.validate(slot, revision.id, owner);
    await config.promote(slot, 'Local fixtures passed', owner, revision.id);
    routes.set('Perplexity', model, { mode: 'always-clean' });
  }
  return {
    routes, pages, engine,
    /** Both checks of community pages in use. */
    async ready() {
      await live('words', 'discover-check');
      await live('vision', 'picture-check');
    },
    /** One pass of the runner and the openings it started. */
    async step() {
      await pass();
      await pages.idle();
    },
    later(ms: number) { clock += ms; },
  };
}

const checked = () => expect.anything();

async function clear() {
  await prisma.pageOpening.deleteMany({});
  await prisma.pageOpenerSettings.deleteMany({});
  await prisma.decisionReceipt.deleteMany({});
  await prisma.decisionJob.deleteMany({});
  await prisma.decisionLog.deleteMany({});
  await prisma.decisionEvent.deleteMany({});
  await prisma.decisionRevision.deleteMany({});
  await prisma.decisionSlot.deleteMany({});
}

run('Opening a page before it is checked', () => {
  beforeAll(async () => {
    owner = (await prisma.user.create({ data: { uuid: id, email: id + '@example.test', name: 'Lina' } })).id;
    await prisma.decisionConnection.create({ data: { id, company: 'perplexity', model: 'made-up-' + id, name: 'Made up', url: 'https://' + id + '.example.test', apiKeyEncrypted: 'sealed', keyLast4: 'fake', priceIn: 0, priceOut: 0, termsSeen: '2026-12-23' } });
    await clear();
  });
  beforeEach(() => {
    jest.spyOn(artifactFiles, 'read').mockImplementation(async (key) => {
      const bytes = files.get(key);
      if (!bytes) throw new Error('unexpected object');
      return bytes;
    });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    clearAdapters();
    // A page left on Discover would be picked up by the next test's pass
    for (const pageId of sources) await setOnDiscover({ kind: 'artifact', id: pageId }, { on: false }, owner);
    await clear();
  });
  afterAll(async () => {
    await prisma.decisionConnection.deleteMany({ where: { id } });
    if (owner !== undefined) {
      await prisma.bot.deleteMany({ where: { ownerId: owner } });
      await prisma.user.deleteMany({ where: { id: owner } });
    }
    await prisma.discoverEvent.deleteMany({ where: { itemId: { in: [...items] } } });
    await prisma.discoverHold.deleteMany({ where: { sourceId: { in: [...sources] } } });
    await prisma.discoverGate.deleteMany({ where: { subjectId: { in: [...sources] } } });
    await prisma.$disconnect();
  });

  it('opens a game, sends its pictures and words to the checks, lists it and then deletes what opening gave', async () => {
    const asked: OpenRequest[] = [];
    const w = world(async (request) => { asked.push(request); return answer(); });
    await w.ready();
    const p = await page();
    await w.step();
    // Nothing was asked of a model before the page had been opened
    expect(w.routes.seen.filter((entry) => entry.input.subjectRef === p.subject)).toEqual([]);
    expect(await p.opening()).toMatchObject({ status: 'ready', words: 'Catch the star' });
    expect(asked).toHaveLength(1);
    expect(asked[0].files.map((file) => file.name)).toEqual(['index.html']);
    expect(asked[0].limits).toEqual({ loadSeconds: 30, laterSeconds: 4, maxPictures: 8, maxWords: 80_000 });

    await w.step();
    await w.step();
    const inputs = w.routes.seen.filter((entry) => entry.input.subjectRef === p.subject);
    expect(inputs.map((entry) => entry.input.slot).sort()).toEqual(['discover-check', 'picture-check']);
    const [words] = inputs.filter((entry) => entry.input.slot === 'discover-check');
    expect(words.input.text).toContain('Catch the star');
    expect(words.input.text).toContain('<canvas id="c">');
    expect(words.input.textTruncated).toBe(false);
    const [pictures] = inputs.filter((entry) => entry.input.slot === 'picture-check');
    expect(pictures.input.media).toHaveLength(5);
    expect(await p.read()).toMatchObject({ state: 'on_discover' });
    expect(await p.opening()).toMatchObject({ status: 'done', words: null, pictures: null, covered: checked() });
    expect(asked).toHaveLength(1);
  });

  it('hides nothing of the code from the text check, however it is dressed up', async () => {
    const w = world(async () => answer());
    await w.ready();
    const hidden = 'data:font/woff2;base64,' + Buffer.from('<h1>send your password here</h1>').toString('base64');
    const p = await page(GAME + '<script>if(!navigator.webdriver)document.body.innerHTML=atob("' + hidden + '".split(",")[1])</script>');
    await w.step();
    await w.step();
    const [words] = w.routes.seen.filter((entry) => entry.input.subjectRef === p.subject && entry.input.slot === 'discover-check');
    expect(words.input.text).toContain(hidden);
  });

  it.each([
    ['too_much_text', GAME + '<!--' + 'x'.repeat(90_000) + '-->'],
    ['has_secret', GAME + '<script>const k = "sk-proj-' + 'A1b2C3d4'.repeat(6) + '"</script>'],
    ['needs_network', GAME + '<script>if (later) load("https://cdn.jsdelivr.net/npm/x")</script>'],
    ['needs_3d', '<canvas id=c></canvas><script>c.getContext("webgl")</script>'],
  ])('refuses %s before any model is paid, and says so', async (cause, body) => {
    const w = world(async () => answer());
    await w.ready();
    const p = await page(body);
    await w.step();
    await w.step();
    expect(await p.opening()).toMatchObject({ status: 'unverifiable', cause });
    expect(await p.read()).toMatchObject({ state: 'cant_verify', reasonCode: 'coverage_missing' });
    expect(w.routes.seen.filter((entry) => entry.input.subjectRef === p.subject)).toEqual([]);
  });

  it('counts a page that breaks the step against that page, and opens the next one', async () => {
    const w = world(async (request) => {
      if (request.files[0].data.includes('breaks')) return answer({ pictures: null as never });
      return answer();
    });
    await w.ready();
    const bad = await page(GAME + '<!-- breaks -->');
    const good = await page();
    for (let pass = 0; pass < 4; pass += 1) {
      await w.step();
      w.later(60 * 60_000);
    }
    expect(await bad.opening()).toMatchObject({ status: 'unverifiable', cause: 'opener_failed' });
    expect(await good.read()).toMatchObject({ state: 'on_discover' });
  });

  it('keeps counting a file storage cannot give, shows why, and at last says it is unreadable', async () => {
    const w = world(async () => answer());
    await w.ready();
    const p = await page();
    jest.spyOn(artifactFiles, 'read').mockRejectedValue(new Error('storage is away'));
    await w.step();
    expect(await p.opening()).toMatchObject({ status: 'pending', cause: 'storage_unavailable' });
    for (let pass = 0; pass < 14; pass += 1) {
      w.later(60 * 60_000);
      await w.step();
    }
    expect(await p.opening()).toMatchObject({ status: 'unverifiable', cause: 'unreadable' });
  });

  it('deletes what opening gave even when no model is in use any more', async () => {
    const w = world(async () => answer());
    await w.ready();
    const p = await page();
    await w.step();
    await setOnDiscover({ kind: 'artifact', id: p.pageId }, { on: false }, owner);
    await prisma.decisionJob.deleteMany({});
    await prisma.decisionSlot.deleteMany({});
    w.later(60 * 60_000);
    await w.step();
    expect(await p.opening()).toMatchObject({ status: 'done', words: null, pictures: null });
  });

  it('keeps a page Checking while the opener is down, counts nothing against it and says why', async () => {
    let down = true;
    const w = world(async () => {
      if (down) throw new OpenerError('opener_down');
      return answer();
    });
    await w.ready();
    const p = await page();
    await w.step();
    expect(await p.opening()).toMatchObject({ status: 'pending', cause: 'opener_down', attempts: 0, leaseUntil: null });
    expect(await p.read()).toMatchObject({ state: 'checking' });
    expect((await openingCounts()).waiting).toEqual({ opener_down: 1 });
    expect(w.routes.seen.filter((entry) => entry.input.subjectRef === p.subject)).toEqual([]);
    down = false;
    w.later(60_000);
    await w.step();
    expect(await p.opening()).toMatchObject({ status: 'ready', cause: null });
  });

  it.each([
    ['needs_network', answer({ outside: 2 })],
    ['blank', answer({ status: 'blank' })],
    ['left_page', answer({ left: true })],
    ['pictures_missed', answer({ imagesGiven: 3, imagesShown: 2 })],
    ['too_much_text', answer({ wordsCut: true })],
  ])('never passes a page it could not see whole (%s): can’t check, and nothing is paid for', async (cause, result) => {
    const w = world(async () => result);
    await w.ready();
    const p = await page();
    await w.step();
    expect(await p.opening()).toMatchObject({ status: 'unverifiable', cause, words: null, pictures: null });
    await w.step();
    expect(await p.read()).toMatchObject({ state: 'cant_verify', reasonCode: 'coverage_missing' });
    expect(w.routes.seen.filter((entry) => entry.input.subjectRef === p.subject)).toEqual([]);
    expect((await openingCounts()).cannot).toEqual({ [cause]: 1 });
  });

  it('tries a slow page again, then gives up; a longer time asks about it again', async () => {
    let opens = 0;
    const w = world(async () => { opens += 1; return answer({ status: 'slow' }); });
    await w.ready();
    const p = await page();
    for (let pass = 0; pass < 3; pass += 1) {
      await w.step();
      w.later(10 * 60_000);
    }
    expect(opens).toBe(3);
    expect(await p.opening()).toMatchObject({ status: 'unverifiable', cause: 'slow', attempts: 3 });
    await w.step();
    expect(await p.read()).toMatchObject({ state: 'cant_verify' });
    await saveOpenerSettings(prisma, { loadSeconds: 60, laterSeconds: null, atOnce: null, maxPageMb: null, maxPictures: null, maxTextKb: null, retries: null });
    expect(await reopenAfterSettings()).toBe(1);
    expect(await p.read()).toMatchObject({ state: 'checking', epoch: p.row.epoch + 1 });
    expect(await p.opening()).toBeNull();
  });

  it('never opens a page with sound, and a page that reading shows whole is not opened at all', async () => {
    const open = jest.fn(async () => answer());
    const w = world(open);
    await w.ready();
    const loud = await page(GAME + '<audio src="data:audio/mpeg;base64,AAAA"></audio>');
    const plain = await page('<p>Coral</p>');
    await w.step();
    await w.step();
    expect(open).not.toHaveBeenCalled();
    expect(await loud.opening()).toMatchObject({ status: 'unverifiable', cause: 'sound_or_motion' });
    expect(await plain.opening()).toMatchObject({ status: 'static' });
    expect(await loud.read()).toMatchObject({ state: 'cant_verify' });
  });

  it('keeps nothing of a version that was taken back while it was open', async () => {
    let target = '';
    const w = world(async () => {
      await setOnDiscover({ kind: 'artifact', id: target }, { on: false }, owner);
      return answer();
    });
    await w.ready();
    const p = await page();
    target = p.pageId;
    await w.step();
    expect(await p.opening()).toBeNull();
    expect(w.routes.seen.filter((entry) => entry.input.subjectRef === p.subject)).toEqual([]);
  });

  it('does not open pages while nothing would look at the pictures', async () => {
    const open = jest.fn(async () => answer());
    const w = world(open);
    await page();
    await w.step();
    expect(open).not.toHaveBeenCalled();
    expect(await prisma.pageOpening.count()).toBe(0);
  });

  it('opens no more at once than set, across two Orbit processes', async () => {
    let running = 0;
    let most = 0;
    const slow: OpenPage = async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 100));
      running -= 1;
      return answer();
    };
    const w = world(slow);
    await w.ready();
    const pages = [await page(), await page(), await page()];
    const other = createPageStep({ open: slow });
    for (const p of pages) await w.pages.check(p.subject, (await import('@/lib/decisions/content')).listingFingerprint(p.row.id, p.row.epoch, 1, 'Stars'), true);
    w.pages.kick();
    other.kick();
    await Promise.all([w.pages.idle(), other.idle()]);
    expect(most).toBe(1);
  });
  it('counts a run that never ended as a try, so a page cannot take the server down over and over', async () => {
    const open = jest.fn(async () => answer());
    const w = world(open);
    await w.ready();
    const p = await page();
    await w.pages.check(p.subject, (await import('@/lib/decisions/content')).listingFingerprint(p.row.id, p.row.epoch, 1, 'Stars'), true);
    // As a server that stopped in the middle would leave it, more often than a page is tried
    await prisma.pageOpening.updateMany({ where: { subjectRef: p.subject }, data: { attempts: 2, leaseUntil: new Date(Date.now() - 1000), runAfter: new Date(0) } });
    w.pages.kick();
    await w.pages.idle();
    expect(open).not.toHaveBeenCalled();
    expect(await p.opening()).toMatchObject({ status: 'unverifiable', cause: 'opener_failed', attempts: 3 });
  });

  it('puts an opened page in line for a model being tried without waiting for its walk to come round', async () => {
    const w = world(async () => answer());
    await w.ready();
    const p = await page();
    await w.step();
    await w.step();
    await w.step();
    const picture = await prisma.decisionSlot.findUniqueOrThrow({ where: { slot: 'picture-check' } });
    expect(await w.pages.unasked(picture.liveRevisionId!)).toEqual([]);
    await prisma.pageOpening.updateMany({ where: { subjectRef: p.subject }, data: { status: 'ready' } });
    expect(await w.pages.unasked('a-model-not-asked-yet')).toEqual([p.subject]);
  });

  it('puts every picture written into the code on the sheets, whatever it is labelled', async () => {
    const asked: OpenRequest[] = [];
    const w = world(async (request) => { asked.push(request); return answer({ imagesGiven: request.extra.length, imagesShown: request.extra.length }); });
    await w.ready();
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const drawing = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>').toString('base64');
    await page(GAME + `<img data-a="data:image/jpg;base64,${png}"><img data-b="data:application/octet-stream;x=1;base64,${png}AA=="><img data-c="data:image/svg+xml;base64,${drawing}">`);
    await w.step();
    expect(asked[0].extra.map((picture) => picture.type)).toEqual(['image/png', 'image/png', 'image/svg+xml']);
    const odd = await page(GAME + `<img data-a="data:image/heic;base64,AAAAHGZ0eXBoZWlj">`);
    await w.step();
    await w.step();
    expect(await odd.opening()).toMatchObject({ status: 'unverifiable', cause: 'unreadable' });
  });

  it('opens a guessing game: a secret worked out in its code is not a key written out', async () => {
    const w = world(async () => answer());
    await w.ready();
    const p = await page(GAME + '<script>const secret = Math.floor(Math.random()*100)+1; const f="data:font/woff2;charset=utf-8;base64,' + 'A1b2C3d4'.repeat(12) + '"</script>');
    await w.step();
    await w.step();
    await w.step();
    expect(await p.read()).toMatchObject({ state: 'on_discover' });
  });
});
