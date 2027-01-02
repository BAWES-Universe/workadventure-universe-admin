/** ROLES_DB_TEST=yes, against a migrated throwaway PostgreSQL. No remote files or providers. */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import { acceptCheckResult, discoverStatus, holdListing, listOnDiscover, setOnDiscover, type ItemRef } from '@/lib/discover';
import { createShelf, retireShelf } from '@/lib/discover-shelves';
import { discoverDetail, discoverPage, playerShelves } from '@/lib/discover-browse';
import { discoverStarred, setDiscoverStar } from '@/lib/discover-stars';
import { recordStar } from '@/lib/discover-measure';
import { POST as shelves } from '@/app/api/discover/shelves/route';
import { POST as page } from '@/app/api/discover/page/route';
import { POST as detail } from '@/app/api/discover/detail/route';
import { POST as star } from '@/app/api/discover/star/route';
import { POST as starred } from '@/app/api/discover/starred/route';

jest.mock('@/lib/discover-measure', () => ({ recordStar: jest.fn() }));
jest.mock('@/lib/discover', () => {
  const real = jest.requireActual('@/lib/discover');
  return { ...real, listOnDiscover: jest.fn(real.listOnDiscover) };
});

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const guest = { person: { signedIn: false }, inChat: false };
const member = (identifier: string) => ({ person: { signedIn: true, identifier }, inChat: false });
const request = (body: object = {}, viewer: object = guest) =>
  new NextRequest('https://orbit.example.test/api/discover', {
    method: 'POST',
    body: JSON.stringify({ viewer, ...body }),
    headers: { authorization: process.env.ADMIN_API_TOKEN! },
  });
const art = (subjectId: string) => ({ kind: 'artifact' as const, subjectId });
const tpl = (subjectId: string) => ({ kind: 'brick_template' as const, subjectId });
const newShelf = { shelf: 'new' };
const denied = { error: 'not_found', message: 'No such artifact.' };

run('Discover gallery and private stars', () => {
  let sara: { id: string; uuid: string; name: string | null }, omar: typeof sara;
  let shelf: string;
  let token: string;
  const items: string[] = [],
    subjects: string[] = [];
  const makePerson = (name: string, isGuest = false) => prisma.user.create({ data: { name, uuid: randomUUID(), isGuest } });
  beforeEach(async () => {
    jest.clearAllMocks();
    token = randomUUID().slice(0, 8);
    sara = await makePerson('Sara' + token);
    omar = await makePerson('Omar');
    shelf = (await createShelf({ slug: 'arcade-' + token, labelEn: 'Arcade', labelAr: 'ألعاب', aliases: ['falcon' + token] }, null)).id;
  });

  afterEach(async () => {
    await prisma.bot.deleteMany({ where: { ownerId: sara.id } });
    await prisma.user.deleteMany({ where: { id: { in: [sara.id, omar.id] } } });
    await prisma.discoverHold.deleteMany({ where: { sourceId: { in: subjects } } });
    await prisma.discoverGate.deleteMany({ where: { subjectId: { in: subjects.splice(0) } } });
    await prisma.discoverEvent.deleteMany({ where: { OR: [{ itemId: { in: items.splice(0) } }, { data: { path: ['shelfId'], equals: shelf } }] } });
    await prisma.discoverShelf.delete({ where: { id: shelf } });
  });
  afterAll(() => prisma.$disconnect());

  /** "Show my name on pages I share" on Orbit's Sharing page. */
  const nameSwitch = (value: boolean) => prisma.userPreference.upsert({
    where: { userId_key: { userId: sara.id, key: 'sharing.nameOnPages' } },
    create: { userId: sara.id, key: 'sharing.nameOnPages', value }, update: { value },
  });

  async function list(ref: ItemRef) {
    subjects.push(ref.id);
    const status = await setOnDiscover(ref, { on: true }, sara.id);
    items.push(status.itemId!);
    const row = await prisma.discoverListing.findFirstOrThrow({ where: { itemId: status.itemId! } });
    const result = await acceptCheckResult({ listingId: row.id, epoch: row.epoch, outcome: { kind: 'pass', shelfId: shelf } });
    expect(result.accepted).toBe(true);
    return row.id;
  }

  async function artifact(title = 'Moon rocket ' + token) {
    const { id } = await prisma.artifact.create({
      data: {
        ownerId: sara.id,
        title: 'PrivateDraft',
        kind: 'app',
        openScope: 'link',
        makerBotId: 'brick-' + token,
        makerName: 'Lina',
        publishedVersion: 1,
        latestVersion: 2,
        publishedTitle: title,
        publishedAt: new Date(),
        versions: { create: [1, 2].map((number) => ({ number, fileKey: randomUUID(), sizeBytes: 10, summary: 'PrivateSummary' })) },
      },
    });
    return { id, listingId: await list({ kind: 'artifact', id }) };
  }

  async function template() {
    const bot = await createBrick({ ownerId: sara.id, name: 'PrivateBot' });
    subjects.push(bot.id);
    const { id } = await prisma.brickTemplate.create({
      data: {
        botId: bot.id,
        makerId: sara.id,
        versions: { create: { number: 1, name: 'Harbor', description: 'Starfish ' + token, contentHash: randomUUID() } },
      },
    });
    return { id, bot: bot.id, listingId: await list({ kind: 'brick_template', id }) };
  }

  it('serves active bilingual shelves to guests and rehomes retired shelf cards in New', async () => {
    const { id } = await artifact();
    const read = await (await shelves(request())).json();
    expect(read.shelves[0]).toMatchObject({ id: 'new', label: { en: 'New', ar: 'جديد' } });
    expect(read.shelves).toContainEqual({ id: shelf, slug: 'arcade-' + token, label: { en: 'Arcade', ar: 'ألعاب' }, artifactsOnly: false, used: true, tags: [] });
    await retireShelf(shelf, null);
    expect((await (await shelves(request())).json()).shelves.map((s: { id: string }) => s.id)).not.toContain(shelf);
    expect((await discoverPage({ shelf }, null)).items).toEqual([]);
    expect((await discoverPage({ ...newShelf, search: token }, null)).items[0]).toMatchObject({ subjectId: id, shelfId: null });
  });

  it('lists a creation under both its categories, filters by one tag and shows only what is in use', async () => {
    const { id, listingId } = await artifact();
    const { shelves: seeded } = await playerShelves();
    const of = (slug: string) => seeded.find((one) => one.slug === slug)!.id;
    const [money, tools] = [of('money'), of('tools')];
    await setOnDiscover({ kind: 'artifact', id }, { second: { shelfId: money }, tags: ['calculator', 'math'] }, sara.id);

    for (const where of [shelf, money]) {
      const items = (await discoverPage({ shelf: where, search: token }, null)).items;
      expect(items).toContainEqual(expect.objectContaining({ listingId, shelfId: shelf, secondShelfId: money, tags: ['calculator', 'math'] }));
    }
    expect((await discoverPage({ shelf: tools, search: token }, null)).items.map((one) => one.listingId)).not.toContain(listingId);
    expect((await discoverPage({ shelf: money, tag: 'math', search: token }, null)).items.map((one) => one.listingId)).toEqual([listingId]);
    expect((await discoverPage({ shelf: money, tag: 'quiz', search: token }, null)).items).toEqual([]);
    // A tag is searched by either of its names, as a category is
    for (const name of ['Calculator', 'حاسبة']) {
      expect((await discoverPage({ shelf: money, search: name }, null)).items.map((one) => one.listingId)).toContain(listingId);
    }

    const read = await playerShelves();
    expect(read.shelves.find((one) => one.id === money)).toMatchObject({ used: true, tags: expect.arrayContaining(['calculator', 'math']) });
    expect(read.shelves.find((one) => one.slug === 'science')).toMatchObject({ used: false, tags: [] });
    expect(read.tags).toContainEqual({ slug: 'calculator', group: 'doing', label: { en: 'Calculator', ar: 'حاسبة' } });
    expect((await detail(request({ listingId }))).status).toBe(200);
    expect((await (await detail(request({ listingId }))).json()).item).toMatchObject({ secondShelfId: money, tags: ['calculator', 'math'] });

    // What is not listed is not counted
    await setOnDiscover({ kind: 'artifact', id }, { on: false }, sara.id);
    expect((await playerShelves()).shelves.find((one) => one.id === money)!.tags).not.toContain('math');
  });

  it('keeps the maker’s second category and tags over the check’s, and swaps the two in one request', async () => {
    const { id } = await artifact();
    const ref = { kind: 'artifact' as const, id };
    const { shelves: seeded } = await playerShelves();
    const of = (slug: string) => seeded.find((one) => one.slug === slug)!.id;
    const [money, tools] = [of('money'), of('tools')];
    await prisma.discoverItem.update({ where: { artifactId: id }, data: { shelfAutoId: tools, makerShelfState: 'unanswered', makerShelfId: null, secondAutoId: money, autoTags: ['calculator'] } });

    let status = await discoverStatus(ref);
    expect(status.second).toEqual({ chosen: money, source: 'auto', maker: { state: 'unanswered', shelfId: null }, auto: money });
    expect(status.tags).toEqual({ chosen: ['calculator'], source: 'auto' });

    status = await setOnDiscover(ref, { shelf: { shelfId: money }, second: { shelfId: tools }, tags: [] }, sara.id);
    expect(status.shelf.chosen).toBe(money);
    expect(status.second).toMatchObject({ chosen: tools, source: 'maker' });
    expect(status.tags).toEqual({ chosen: [], source: 'maker' });

    await expect(setOnDiscover(ref, { second: { shelfId: money } }, sara.id)).rejects.toMatchObject({ code: 'same_category', status: 422 });
    expect((await setOnDiscover(ref, { second: 'none' }, sara.id)).second).toMatchObject({ chosen: null, source: 'maker' });

    status = await setOnDiscover(ref, { shelf: 'auto', second: 'auto', tags: 'auto' }, sara.id);
    expect([status.shelf.chosen, status.second.chosen, status.tags.chosen]).toEqual([tools, money, ['calculator']]);
  });

  it('stores what a check saw beside the category, and clears it for the next version', async () => {
    const { id, listingId } = await artifact();
    const { shelves: seeded } = await playerShelves();
    const of = (slug: string) => seeded.find((one) => one.slug === slug)!.id;
    const ref = { kind: 'artifact' as const, id };
    await prisma.discoverListing.update({ where: { id: listingId }, data: { state: 'checking', listedAt: null, checkQueuedAt: new Date() } });
    const row = await prisma.discoverListing.findUniqueOrThrow({ where: { id: listingId } });
    await acceptCheckResult({ listingId, epoch: row.epoch, outcome: { kind: 'pass', shelfId: shelf, secondId: of('money'), tags: ['calculator', 'not-a-tag'] } });
    const status = await discoverStatus(ref);
    expect([status.shelf.auto, status.second.auto, status.tags.chosen]).toEqual([shelf, of('money'), ['calculator']]);

    await prisma.artifact.update({ where: { id }, data: { publishedVersion: 2 } });
    await setOnDiscover(ref, { on: true }, sara.id);
    const next = await discoverStatus(ref);
    expect([next.shelf.auto, next.second.auto, next.tags.chosen]).toEqual([null, null, []]);
  });

  it('returns only the approved card and open target, with no private account or running Brick ids', async () => {
    const { id, listingId } = await artifact();
    const response = await detail(request({ listingId }));
    expect(response.status).toBe(200);
    const actual = await response.json();
    expect(actual).toEqual({
      item: {
        listingId,
        kind: 'artifact',
        subjectId: id,
        version: 1,
        listedAt: expect.any(String),
        shelfId: shelf,
        secondShelfId: null,
        tags: [],
        title: 'Moon rocket ' + token,
        artifactKind: 'app',
        makerName: sara.name,
        makerHandle: null,
        brickName: 'Lina',
        starred: false,
      },
      collections: [],
    });
    expect(await (await detail(request(art(id)))).json()).toEqual(actual);
    expect(await (await detail(request(tpl(id)))).json()).toEqual(denied);
    expect((await detail(request({ listingId, ...art(id) }))).status).toBe(400);
  });

  it('uses the maker page’s own name and only the viewer’s collections as soon as those tables exist', async () => {
    const a = await artifact();
    // Keep O1 independently deployable. These transaction-local O2 projections shadow
    // any live relations for this connection only, then disappear at commit.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`CREATE TEMP TABLE discover_makers(user_id text, name text, handle text, enabled boolean) ON COMMIT DROP`;
      await tx.$executeRaw`CREATE TEMP TABLE discover_collections(id text, owner_id text, title text, curated boolean) ON COMMIT DROP`;
      await tx.$executeRaw`CREATE TEMP TABLE discover_collection_entries(collection_id text, kind text, subject_id text) ON COMMIT DROP`;
      await tx.$executeRaw`INSERT INTO discover_makers VALUES (${sara.id}, 'Lina', 'lina', true)`;
      await tx.$executeRaw`INSERT INTO discover_collections VALUES
        ('a', ${sara.id}, 'Other account', false), ('b', ${omar.id}, 'Mine', false), ('c', ${omar.id}, 'Team', true)`;
      await tx.$executeRaw`INSERT INTO discover_collection_entries SELECT id, 'artifact', ${a.id} FROM discover_collections`;
      const mine = await discoverDetail(a.listingId, omar.id, tx);
      expect(mine.collections).toEqual([{ id: 'b', title: 'Mine' }]);
      expect(mine.item).toMatchObject({ makerName: 'Lina', makerHandle: 'lina' });
      await tx.$executeRaw`UPDATE discover_makers SET enabled = false`;
      const guestView = await discoverDetail(a.listingId, null, tx);
      expect(guestView.collections).toEqual([]);
      expect(guestView.item).toMatchObject({ makerName: sara.name, makerHandle: 'lina' });
    });
  });

  it('credits a page to its Brick, and to the person until they turn Show my name off', async () => {
    const a = await artifact();
    await setDiscoverStar(art(a.id), omar.id, true);
    const credits = async () => [(await discoverDetail(a.listingId, null)).item, (await discoverStarred({}, omar.id)).items[0]];
    for (const card of await credits()) expect(card).toMatchObject({ makerName: sara.name, brickName: 'Lina' });
    await nameSwitch(false);
    for (const card of await credits()) expect(card).toMatchObject({ makerName: null, makerHandle: null, brickName: 'Lina' });
    // An account that never picked a name can carry its email over from sign-in
    await nameSwitch(true);
    await prisma.user.update({ where: { id: sara.id }, data: { name: 'sara@example.test' } });
    for (const card of await credits()) expect(card).toMatchObject({ makerName: null, brickName: 'Lina' });
    await prisma.user.update({ where: { id: sara.id }, data: { name: sara.name } });
  });

  it('filters by public title, description, chosen name, alias, Arabic shelf label and format before paging', async () => {
    const a = await artifact();
    const t = await template();
    const ids = async (search: string) => (await discoverPage({ shelf, search }, null)).items.map((item) => item.subjectId).sort();
    expect(await ids('rocket moon')).toEqual([a.id]);
    expect(await ids('fish')).toEqual([t.id]);
    expect(await ids('Sara' + token)).toEqual([a.id, t.id].sort());
    await nameSwitch(false);
    expect(await ids('Sara' + token)).toEqual([t.id]); // search never reaches a name that is not shown
    await nameSwitch(true);
    expect(await ids('falcon' + token)).toEqual([a.id, t.id].sort());
    // A second category is found by its other names too
    const { id: second } = await createShelf({ slug: 'second-' + token, labelEn: 'Second', labelAr: 'ثانية', aliases: ['otter' + token] }, null);
    await setOnDiscover({ kind: 'artifact', id: a.id }, { second: { shelfId: second } }, sara.id);
    expect(await ids('otter' + token)).toEqual([a.id]);
    expect(await ids('ألعاب')).toEqual([a.id, t.id].sort());
    for (const secret of ['PrivateDraft', 'PrivateSummary', 'PrivateBot', '%_']) expect(await ids(secret)).toEqual([]);
    const filtered = await (await page(request({ shelf, limit: 1, format: 'app' }))).json();
    expect(filtered).toEqual({ items: [expect.objectContaining({ subjectId: a.id })], next: null });
    expect((await discoverPage({ shelf, format: 'brick_template' }, null)).items).toEqual([expect.objectContaining({ subjectId: t.id, brickName: 'Harbor' })]);
    const picks = { shelf: 'picks', search: token };
    expect((await discoverPage(picks, null)).items).toEqual([]);
    await prisma.brickTemplate.update({ where: { id: t.id }, data: { pickedAt: new Date(), pickedById: omar.id } });
    expect((await discoverPage(picks, null)).items.map((card) => card.subjectId)).toEqual([t.id]);
  });

  it('uses the listing id to page past timestamp ties and skips a newer insertion on return', async () => {
    const ids = [(await artifact()).listingId, (await artifact()).listingId, (await artifact()).listingId].sort().reverse();
    await prisma.discoverListing.updateMany({ where: { id: { in: ids } }, data: { listedAt: new Date('2026-01-01') } });
    const first = await (await page(request({ shelf, limit: 2 }))).json();
    expect(first.items.map((item: { listingId: string }) => item.listingId)).toEqual(ids.slice(0, 2));
    expect(first.next).toEqual({ listedAt: '2026-01-01T00:00:00.000Z', listingId: ids[1] });
    await artifact();
    const next = await (await page(request({ shelf, limit: 2, after: first.next }))).json();
    expect(next).toEqual({ items: [expect.objectContaining({ listingId: ids[2] })], next: null });
  });

  it.each(['unpublished', 'narrowed', 'new version', 'held', 'banned', 'deleted Brick', 'off'])(
    'rejects a card that became %s between selection and resolution',
    async (change) => {
      const brick = change === 'deleted Brick' ? await template() : null;
      const { id, listingId } = brick ?? (await artifact());
      const real = jest.requireActual<typeof import('@/lib/discover')>('@/lib/discover').listOnDiscover;
      jest.mocked(listOnDiscover).mockImplementationOnce(async (...args) => {
        const selected = await real(...args);
        expect(selected.items.map((item) => item.listingId)).toContain(listingId);
        if (change === 'held') await holdListing(listingId, 'policy', omar.id);
        else if (change === 'banned') await prisma.ban.create({ data: { userId: sara.id, reason: 'fixture', isActive: true } });
        else if (brick) await prisma.bot.update({ where: { id: brick.bot }, data: { deletedAt: new Date(), goneAt: new Date(), enabled: false } });
        else if (change === 'off') await setOnDiscover({ kind: 'artifact', id }, { on: false }, sara.id);
        else
          await prisma.artifact.update({
            where: { id },
            data: change === 'narrowed' ? { openScope: 'me' } : { publishedVersion: change === 'unpublished' ? null : 2 },
          });
        return selected;
      });
      expect((await discoverPage({ shelf, search: token }, null)).items).toEqual([]);
      expect((await discoverPage({ shelf, search: token }, null)).items).toEqual([]);
      const response = await detail(request({ listingId }));
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual(denied);
    },
  );

  it('guests, unresolved identifiers and guest rows cannot save or see saves', async () => {
    const { id } = await artifact();
    const other = await makePerson('Ali', true);
    try {
      for (const who of [guest, { person: { signedIn: false, identifier: sara.uuid }, inChat: false }, member(other.uuid), member(randomUUID())]) {
        expect((await star(request({ ...art(id), starred: true }, who))).status).toBe(403);
        expect((await starred(request({}, who))).status).toBe(403);
      }
      expect(await prisma.artifactStar.count({ where: { artifactId: id } })).toBe(0);
    } finally {
      await prisma.user.delete({ where: { id: other.id } });
    }
  });

  it('keeps stars private, counts the first save once, and supports Undo even if measurement is down', async () => {
    const { id, listingId } = await artifact();
    const save = (value: boolean) => star(request({ ...art(id), starred: value }, member(omar.uuid)));
    jest.mocked(recordStar).mockImplementationOnce(() => {
      throw new Error('fixture');
    });
    expect(await (await save(true)).json()).toEqual({ starred: true });
    expect(await (await save(true)).json()).toEqual({ starred: true });
    expect(recordStar).toHaveBeenCalledTimes(1);
    expect(recordStar).toHaveBeenCalledWith({ ...art(id), version: 1 }, omar.id, expect.anything());
    expect((await discoverDetail(listingId, omar.id)).item.starred).toBe(true);
    expect((await discoverDetail(listingId, sara.id)).item.starred).toBe(false);
    expect((await discoverDetail(listingId, null)).item.starred).toBe(false);
    expect((await discoverStarred({}, sara.id)).items).toEqual([]);
    expect((await (await starred(request({}, member(omar.uuid)))).json()).items).toHaveLength(1);
    expect(await (await save(false)).json()).toEqual({ starred: false });
    expect((await discoverDetail(listingId, omar.id)).item.starred).toBe(false);
    expect((await discoverStarred({}, omar.id)).items).toEqual([]);
  });

  it('merges newest saves across both kinds, hides lost access and restores the existing row', async () => {
    const a = await artifact();
    const t = await template();
    await setDiscoverStar(art(a.id), omar.id, true);
    await setDiscoverStar(tpl(t.id), omar.id, true);
    await prisma.artifactStar.updateMany({ where: { artifactId: a.id }, data: { createdAt: new Date('2025-12-17') } });
    const first = await discoverStarred({ limit: 1 }, omar.id);
    expect(first.items).toEqual([expect.objectContaining({ subjectId: t.id, listingId: t.listingId })]);
    expect((await discoverStarred({ limit: 1, after: first.next }, omar.id)).items).toEqual([
      expect.objectContaining({ subjectId: a.id, version: 1, title: 'Moon rocket ' + token }),
    ]);
    await prisma.artifact.update({ where: { id: a.id }, data: { openScope: 'me' } });
    await prisma.brickTemplate.update({ where: { id: t.id }, data: { stoppedAt: new Date() } });
    expect((await discoverStarred({}, omar.id)).items).toEqual([]);
    await expect(setDiscoverStar(art(a.id), omar.id, true)).rejects.toMatchObject({ status: 404 });
    await expect(setDiscoverStar(tpl(t.id), omar.id, true)).rejects.toMatchObject({ status: 404 });
    await prisma.artifact.update({ where: { id: a.id }, data: { openScope: 'link' } });
    await prisma.brickTemplate.update({ where: { id: t.id }, data: { stoppedAt: null, audience: 'link' } });
    const back = await discoverStarred({}, omar.id);
    expect(back.items.map((card) => card.subjectId)).toEqual([t.id, a.id]);
    expect(back.items.every((card) => card.listingId === '')).toBe(true);
    expect((await discoverPage({ shelf }, omar.id)).items).toEqual([]);
    await setDiscoverStar(tpl(t.id), omar.id, false);
    expect((await discoverStarred({}, omar.id)).items.map((item) => item.subjectId)).toEqual([a.id]);
    await prisma.artifact.delete({ where: { id: a.id } });
    expect(await prisma.artifactStar.count({ where: { artifactId: a.id } })).toBe(0);
  });

  it('rechecks publication and expiry for private saves, including legacy pages that follow the latest', async () => {
    const { id } = await artifact();
    await setDiscoverStar(art(id), omar.id, true);
    await prisma.artifact.update({ where: { id }, data: { publishedVersion: null, publishedTitle: null, publishedAt: null } });
    const saved = async () => (await discoverStarred({}, omar.id)).items;
    expect(await saved()).toEqual([]);
    await prisma.artifact.update({ where: { id }, data: { followsLatest: true } });
    expect(await saved()).toEqual([expect.objectContaining({ version: 2, listingId: '' })]);
    await prisma.artifact.update({ where: { id }, data: { expiresAt: new Date(0) } });
    expect(await saved()).toEqual([]);
    await expect(setDiscoverStar(art(id), omar.id, true)).rejects.toMatchObject({ status: 404 });
    await setDiscoverStar(art(id), omar.id, false);
    expect(await prisma.artifactStar.count({ where: { artifactId: id } })).toBe(0);
  });

  it('hides the retained save when the maker is banned or the page is held', async () => {
    const { id, listingId } = await artifact();
    await setDiscoverStar(art(id), omar.id, true);
    const ban = await prisma.ban.create({ data: { userId: sara.id, reason: 'fixture', isActive: true } });
    expect((await discoverStarred({}, omar.id)).items).toEqual([]);
    await prisma.ban.delete({ where: { id: ban.id } });
    expect((await discoverStarred({}, omar.id)).items).toHaveLength(1);
    await holdListing(listingId, 'policy', omar.id);
    expect((await discoverStarred({}, omar.id)).items).toEqual([]);
    expect(await prisma.artifactStar.count({ where: { artifactId: id } })).toBe(1);
  });

  it('hard account deletion clears the private row and only that person’s saves', async () => {
    const { id } = await artifact();
    await setDiscoverStar(art(id), omar.id, true);
    await setDiscoverStar(art(id), sara.id, true);
    await prisma.user.delete({ where: { id: omar.id } });
    expect(await prisma.artifactStar.findMany({ where: { artifactId: id } })).toEqual([expect.objectContaining({ userId: sara.id })]);
  });
  it('names and searches a maker by the name written for their page, else by the name they go by', async () => {
    const a = await artifact();
    const t = await template();
    await setDiscoverStar(art(a.id), omar.id, true);
    const shown = async () => [
      (await discoverDetail(a.listingId, null)).item,
      (await discoverPage({ ...newShelf, search: token }, null)).items.find((card) => card.subjectId === a.id)!,
      (await discoverStarred({}, omar.id)).items[0],
    ];
    const ids = async (search: string) => (await discoverPage({ shelf, search }, null)).items.map((item) => item.subjectId).sort();
    // These stand in for the opt-in tables of the next release. Create only what is missing and remove only that.
    const missing = (await prisma.$queryRaw<{ name: string }[]>`
      SELECT n AS name FROM unnest(ARRAY['discover_makers', 'discover_collections', 'discover_collection_entries']) n WHERE to_regclass(n) IS NULL`).map((row) => row.name);
    const make: Record<string, string> = {
      discover_makers: 'CREATE TABLE discover_makers(user_id text PRIMARY KEY, name text, handle text, enabled boolean)',
      discover_collections: 'CREATE TABLE discover_collections(id text, owner_id text, title text, curated boolean)',
      discover_collection_entries: 'CREATE TABLE discover_collection_entries(collection_id text, kind text, subject_id text)',
    };
    for (const name of missing) await prisma.$executeRawUnsafe(make[name]);
    try {
      for (const card of await shown()) expect(card).toMatchObject({ makerName: sara.name, makerHandle: null });
      expect(await ids('Sara' + token)).toEqual([a.id, t.id].sort());
      await prisma.$executeRaw`INSERT INTO discover_makers (user_id, name, handle, enabled) VALUES (${sara.id}, ${'Lina' + token}, ${'lina' + token}, TRUE)`;
      for (const card of await shown()) expect(card).toMatchObject({ makerName: 'Lina' + token, makerHandle: 'lina' + token });
      expect(await ids('Lina' + token)).toEqual([a.id, t.id].sort());
      expect(await ids('Sara' + token)).toEqual([]);
      await prisma.$executeRaw`UPDATE discover_makers SET enabled = false WHERE user_id = ${sara.id}`;
      for (const card of await shown()) expect(card).toMatchObject({ makerName: sara.name, makerHandle: 'lina' + token });
      expect(await ids('Lina' + token)).toEqual([]);
    } finally {
      await prisma.$executeRaw`DELETE FROM discover_makers WHERE user_id = ${sara.id}`;
      for (const name of [...missing].reverse()) await prisma.$executeRawUnsafe(`DROP TABLE ${name}`);
    }
  });
});
