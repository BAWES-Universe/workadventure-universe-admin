/** ROLES_DB_TEST=yes, against a migrated throwaway PostgreSQL. No remote files or providers. */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import { acceptCheckResult, setOnDiscover, type ItemRef } from '@/lib/discover';
import { createShelf } from '@/lib/discover-shelves';
import { discoverDetail, discoverPage, discoverRanked, discoverRows } from '@/lib/discover-browse';
import { discoverStarred, setDiscoverStar } from '@/lib/discover-stars';
import { share, sharedRankings } from '@/lib/discover-counts';
import { makerStats } from '@/lib/discover-stats';
import { acceptRender, onDiscoverNow, recordFact } from '@/lib/artifact-analytics/facts';
import { POST as star } from '@/app/api/discover/star/route';
import { POST as stats } from '@/app/api/discover/stats/route';
import { POST as rows } from '@/app/api/discover/rows/route';
import { POST as ranked } from '@/app/api/discover/ranked/route';

jest.mock('@/lib/discover-measure', () => ({ recordStar: jest.fn() }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const DAY = 24 * 60 * 60_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const viewer = (identifier?: string) => ({ person: identifier ? { signedIn: true, identifier } : { signedIn: false }, inChat: false });
const request = (body: object, who = viewer()) =>
  new NextRequest('https://orbit.example.test/api/discover', {
    method: 'POST',
    body: JSON.stringify({ viewer: who, ...body }),
    headers: { authorization: process.env.ADMIN_API_TOKEN! },
  });

run('Public stars and people who opened it', () => {
  type Person = { id: string; uuid: string };
  let maker: Person;
  let shelf: string;
  const people: string[] = [];
  const items: string[] = [];
  const subjects: string[] = [];

  // A counted person is a week old; `young` is not
  const person = async (options: { young?: boolean; guest?: boolean } = {}): Promise<Person> => {
    const user = await prisma.user.create({
      data: { name: 'Person', uuid: randomUUID(), isGuest: !!options.guest, createdAt: ago(options.young ? 1 : 400) },
    });
    people.push(user.id);
    return { id: user.id, uuid: user.uuid! };
  };
  const crowd = (size: number) => Promise.all(Array.from({ length: size }, () => person()));

  beforeEach(async () => {
    maker = await person();
    const token = randomUUID().slice(0, 8);
    shelf = (await createShelf({ slug: 'stars-' + token, labelEn: 'Stars', labelAr: 'نجوم' }, null)).id;
  });

  afterEach(async () => {
    await prisma.artifactFact.deleteMany({ where: { artifactId: { in: subjects } } });
    await prisma.bot.deleteMany({ where: { ownerId: { in: people } } });
    await prisma.user.deleteMany({ where: { id: { in: people.splice(0) } } });
    await prisma.discoverGate.deleteMany({ where: { subjectId: { in: subjects.splice(0) } } });
    await prisma.discoverEvent.deleteMany({ where: { OR: [{ itemId: { in: items.splice(0) } }, { data: { path: ['shelfId'], equals: shelf } }] } });
    await prisma.discoverShelf.delete({ where: { id: shelf } });
  });
  beforeAll(() => {
    // Every read here follows a write: nothing is shared between them
    share.rankingsMs = 0;
    share.sinceMs = 0;
  });
  afterAll(() => prisma.$disconnect());

  async function list(ref: ItemRef, owner: Person) {
    subjects.push(ref.id);
    const status = await setOnDiscover(ref, { on: true }, owner.id);
    items.push(status.itemId!);
    const row = await prisma.discoverListing.findFirstOrThrow({ where: { itemId: status.itemId! } });
    await acceptCheckResult({ listingId: row.id, epoch: row.epoch, outcome: { kind: 'pass', shelfId: shelf } });
    return row.id;
  }

  async function page(title = 'Moon Maze', owner = maker) {
    const { id } = await prisma.artifact.create({
      data: {
        ownerId: owner.id,
        title,
        kind: 'app',
        openScope: 'link',
        makerBotId: randomUUID(),
        makerName: 'Lina',
        publishedVersion: 1,
        latestVersion: 2,
        publishedTitle: title,
        publishedAt: new Date(),
        versions: { create: [1, 2].map((number) => ({ number, fileKey: randomUUID(), sizeBytes: 10 })) },
      },
    });
    return { id, listingId: await list({ kind: 'artifact', id }, owner) };
  }

  const card = async (id: string, userId: string | null = null) => (await discoverDetail({ kind: 'artifact', subjectId: id }, userId)).item;
  const save = (id: string, userId: string, counted?: boolean, starred = true) =>
    setDiscoverStar({ kind: 'artifact', subjectId: id }, userId, starred, counted);

  /** An opening that appeared on screen, as the open route and the receipt record it. */
  async function open(artifactId: string, userId: string | null, options: { version?: number; fromChat?: boolean; receiptFirst?: boolean; days?: number } = {}) {
    const openingId = randomUUID();
    const version = options.version ?? 1;
    const at = ago(options.days ?? 0).getTime();
    const receipt = () => acceptRender({ openingId, artifactId, version, openedAt: at, surface: 'game', viewer: userId ? 'person' : 'guest', userId });
    const opened = () =>
      recordFact({ name: 'artifact_opened', artifactId, version, openingId, surface: 'game', viewer: userId ? 'person' : 'guest' }, userId, at, undefined, options.fromChat);
    if (options.receiptFirst) {
      await receipt();
      await opened();
    } else {
      await opened();
      await receipt();
    }
  }

  it('sends a number only from five, and counts an account once across versions', async () => {
    const { id } = await page();
    const five = await crowd(5);
    for (const someone of five.slice(0, 4)) {
      await save(id, someone.id, true);
      await open(id, someone.id);
      await open(id, someone.id, { version: 2 });
    }
    let shown = await card(id);
    expect(shown).not.toHaveProperty('stars');
    expect(shown).not.toHaveProperty('opened');

    await save(id, five[4].id, true);
    await open(id, five[4].id, { receiptFirst: true });
    shown = await card(id);
    expect(shown).toMatchObject({ stars: 5, opened: 5, isNew: true, own: false, starCounted: false });
    expect(await card(id, five[4].id)).toMatchObject({ starCounted: true });
    expect(await card(id, maker.id)).toMatchObject({ own: true });
    expect((await discoverPage({ shelf }, null)).items[0]).toMatchObject({ stars: 5, opened: 5 });

    // Taken back: under five again, so nothing
    await save(id, five[0].id, undefined, false);
    expect(await card(id)).not.toHaveProperty('stars');
  });

  it('never counts the maker, a guest, a week-old account or an opening from a chat', async () => {
    const { id } = await page();
    for (const someone of await crowd(5)) await open(id, someone.id);
    await save(id, maker.id, true);
    await open(id, maker.id);
    await open(id, (await person({ young: true })).id);
    await open(id, null);
    await open(id, (await person()).id, { fromChat: true });
    await open(id, (await person()).id, { fromChat: true, receiptFirst: true });
    expect(await card(id)).toMatchObject({ opened: 5 });
    for (const someone of await crowd(4)) await save(id, someone.id, true);
    // The maker's own star is not the fifth
    expect(await card(id)).not.toHaveProperty('stars');
  });

  it('counts only openings made while the page was on Discover, and shows nothing once it leaves', async () => {
    const { id } = await page();
    const early = await person();
    await setOnDiscover({ kind: 'artifact', id }, { on: false }, maker.id);
    await open(id, early.id);
    await list({ kind: 'artifact', id }, maker);
    const five = await crowd(5);
    for (const someone of five) {
      await open(id, someone.id);
      await save(id, someone.id, true);
    }
    expect(await card(id)).toMatchObject({ opened: 5, stars: 5 });

    await setOnDiscover({ kind: 'artifact', id }, { on: false }, maker.id);
    const [kept] = (await discoverStarred({}, five[0].id)).items;
    expect(kept).toMatchObject({ subjectId: id, starred: true, starCounted: true, isNew: false });
    expect(kept).not.toHaveProperty('stars');
    expect(kept).not.toHaveProperty('opened');
  });

  it('goes by whether the page was on Discover when it was opened, not when the opening is written down', async () => {
    const { id } = await page();
    const [first, second] = await crowd(2);
    const write = (userId: string, openingId: string, listed?: boolean) =>
      recordFact({ name: 'artifact_opened', artifactId: id, version: 1, openingId, surface: 'game', viewer: 'person' }, userId, Date.now(), undefined, false, listed);
    const kept = async (openingId: string) => (await prisma.artifactFact.findUniqueOrThrow({ where: { id: openingId } })).publicOpen;

    const whileListed = await onDiscoverNow(id);
    await setOnDiscover({ kind: 'artifact', id }, { on: false }, maker.id);
    const whileOff = await onDiscoverNow(id);
    expect([whileListed, whileOff]).toEqual([true, false]);

    const [before, after] = [randomUUID(), randomUUID()];
    await write(first.id, before, whileListed);
    await write(second.id, after, whileOff);
    expect([await kept(before), await kept(after)]).toEqual([true, false]);
  });

  it('keeps an old private star private until its person taps Star, and gives it back on Undo', async () => {
    const { id } = await page();
    const keeper = await person();
    await prisma.artifactStar.create({ data: { userId: keeper.id, artifactId: id } });
    for (const someone of await crowd(4)) await save(id, someone.id, true);
    expect(await card(id, keeper.id)).toMatchObject({ starred: true, starCounted: false });
    expect(await card(id)).not.toHaveProperty('stars');

    // An older game saves again without saying: still private
    await save(id, keeper.id);
    expect(await card(id, keeper.id)).toMatchObject({ starCounted: false });

    const answer = await (await star(request({ kind: 'artifact', subjectId: id, starred: true, public: true }, viewer(keeper.uuid)))).json();
    expect(answer).toEqual({ starred: true, starCounted: true, stars: 5 });
    const since = (await prisma.artifactStar.findUniqueOrThrow({ where: { userId_artifactId: { userId: keeper.id, artifactId: id } } })).countedAt;
    await save(id, keeper.id, true);
    expect((await prisma.artifactStar.findUniqueOrThrow({ where: { userId_artifactId: { userId: keeper.id, artifactId: id } } })).countedAt).toEqual(since);

    expect(await (await star(request({ kind: 'artifact', subjectId: id, starred: true, public: false }, viewer(keeper.uuid)))).json()).toEqual({
      starred: true,
      starCounted: false,
    });
  });

  it('counts stars and Bricks made from a template', async () => {
    const bot = await createBrick({ ownerId: maker.id, name: 'Tutor' });
    const template = await prisma.brickTemplate.create({
      data: { botId: bot.id, makerId: maker.id, versions: { create: { number: 1, name: 'Language tutor', contentHash: randomUUID() } } },
    });
    await list({ kind: 'brick_template', id: template.id }, maker);
    for (const [index, someone] of (await crowd(5)).entries()) {
      await setDiscoverStar({ kind: 'brick_template', subjectId: template.id }, someone.id, true, true);
      for (let i = 0; i <= (index === 0 ? 1 : 0); i++) {
        const made = await createBrick({ ownerId: someone.id, name: 'Mine ' + index + i });
        await prisma.brickTemplateUse.create({ data: { botId: made.id, templateId: template.id, versionNumber: 1, makerId: maker.id, makerName: 'Sara', templateName: 'Language tutor' } });
      }
    }
    const { item } = await discoverDetail({ kind: 'brick_template', subjectId: template.id }, null);
    expect(item).toMatchObject({ stars: 5, made: 5 });
    expect(item).not.toHaveProperty('opened');
  });

  it('hides a row with too little, and ranks what qualifies', async () => {
    const lina = await person();
    const omar = await person();
    const first = await page('One');
    const second = await page('Two', lina);
    const third = await page('Three', omar);
    const fans = await crowd(7);
    for (const someone of fans) await open(first.id, someone.id, { days: 2 });
    for (const someone of fans.slice(0, 6)) await open(second.id, someone.id, { days: 2 });

    const ours = (row: { subjectId: string }[]) => row.map((one) => one.subjectId).filter((id) => subjects.includes(id));
    // Two qualify: Popular and Trending stay hidden, Fresh finds has all three new ones
    let read = await discoverRows(null);
    expect([ours(read.popular), ours(read.trending)]).toEqual([[], []]);

    for (const someone of fans.slice(0, 5)) await open(third.id, someone.id, { days: 2 });
    for (const someone of fans.slice(0, 5)) await save(third.id, someone.id, true);
    // Rows are worked out over whole days: today's stars move them tomorrow
    read = await discoverRows(null, undefined, new Date(Date.now() + DAY));
    expect(ours(read.popular)).toEqual([third.id, first.id, second.id]);
    expect(ours(read.trending)).toEqual([third.id, first.id, second.id]);
    expect(read.popular[0]).toMatchObject({ opened: 5, stars: 5 });

    const category = await discoverRanked({ sort: 'popular', shelf, limit: 2 }, null, new Date(Date.now() + DAY));
    expect(category.items.map((one) => one.subjectId)).toEqual([third.id, first.id]);
    expect(category.next).toBe(2);
    expect((await discoverRanked({ sort: 'popular', shelf, offset: 2 }, null, new Date(Date.now() + DAY))).items.map((one) => one.subjectId)).toEqual([second.id]);

    expect((await rows(request({ language: 'ar' }))).status).toBe(200);
    expect((await ranked(request({ sort: 'trending', shelf }))).status).toBe(200);
  });

  it('gives a maker their own numbers and nobody else’s', async () => {
    const { id } = await page();
    await page('Quiet one');
    await prisma.discoverListing.updateMany({ where: { item: { artifactId: id } }, data: { listedAt: ago(40) } });
    const fans = await crowd(8);
    for (const someone of fans) await open(id, someone.id, { days: 10 });
    for (const someone of fans.slice(0, 6)) await open(id, someone.id, { days: 17 });
    // Oldest first: a second render by one account within the hour is refused, whatever day it says
    for (const days of [25, 29]) for (const someone of fans.slice(0, 6)) await open(id, someone.id, { days });
    for (const someone of fans) await open(id, someone.id);
    for (const someone of fans.slice(0, 3)) await save(id, someone.id, true);

    const { items: mine } = await makerStats(maker.id);
    const moon = mine.find((one) => one.card.subjectId === id)!;
    expect(moon).toMatchObject({ opened: 8, nobody: false, usual: 6, better: true });
    expect(moon).not.toHaveProperty('stars');
    expect(moon.weeks!.map((week) => week.people)).toEqual([6, 6, 6, 8, 8]);
    expect(mine.find((one) => one.card.subjectId !== id)).toMatchObject({ nobody: true });

    // Another member asking gets their own (none), a guest nothing at all
    const other = fans[0];
    expect(await (await stats(request({}, viewer(other.uuid)))).json()).toEqual({ items: [] });
    expect((await stats(request({}))).status).toBe(403);
    expect((await stats(request({ subjectId: id }, viewer(other.uuid)))).status).toBe(400);
  });

  it('says nobody only when nobody but the maker ever had it on screen, and since when it counts', async () => {
    const chatted = await page('Opened in chats');
    const before = await page('Opened before counting');
    const own = await page('Only its maker');
    const untouched = await page('Never opened');
    await prisma.discoverListing.updateMany({
      where: { item: { artifactId: { in: [chatted.id, before.id, own.id, untouched.id] } } },
      data: { listedAt: ago(40) },
    });
    const [friend] = await crowd(1);
    await open(chatted.id, friend.id, { fromChat: true });
    await open(chatted.id, null);
    await open(before.id, friend.id);
    await prisma.artifactFact.updateMany({ where: { artifactId: before.id }, data: { publicOpen: null } });
    await open(own.id, maker.id);

    const { items: mine } = await makerStats(maker.id);
    const of = (id: string) => mine.find((one) => one.card.subjectId === id)!;
    expect(of(chatted.id)).toMatchObject({ nobody: false, since: expect.any(String) });
    expect(of(before.id)).toMatchObject({ nobody: false });
    expect(of(own.id)).toMatchObject({ nobody: true });
    expect(of(untouched.id)).toMatchObject({ nobody: true, since: expect.any(String) });
    // Weeks before counting began are not drawn as quiet ones
    expect(of(untouched.id).weeks!.length).toBeLessThan(5);
    expect(of(untouched.id)).not.toHaveProperty('usual');
  });

  it('shares one read of the ranking for a while, and reads again on another day', async () => {
    share.rankingsMs = 60_000;
    try {
      const day = new Date(Date.now() + 40 * DAY);
      const first = sharedRankings(day);
      expect(sharedRankings(day)).toBe(first);
      await first;
      expect(sharedRankings(day)).toBe(first);
      expect(sharedRankings(new Date(day.getTime() + DAY))).not.toBe(first);
    } finally {
      share.rankingsMs = 0;
    }
  });
});
