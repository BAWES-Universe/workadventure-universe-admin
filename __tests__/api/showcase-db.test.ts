/**
 * Run with ROLES_DB_TEST=yes on a throwaway, migrated PostgreSQL database.
 * The Showcase: who may see it, who may put work in it, and that only what is on Discover now is ever shown.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { acceptCheckResult, holdListing, reconcileDiscover, releaseHold, setOnDiscover, type ItemRef } from '@/lib/discover';
import { NEEDS_CHANGES_REASONS } from '@/lib/discover-reasons';
import { ensureBuiltInRoles } from '@/lib/roles';
import { joinUniverse, leaveUniverse } from '@/lib/universe-members';
import { MAX_OFFERS_PER_HOUR, MAX_WAITING, SHOWCASE_SIZE } from '@/lib/showcase';
import { acceptShowcaseWords, pendingShowcaseWords, recheckShowcaseWords, showcaseWords, type Verdict as WordsVerdict } from '@/lib/showcase-words';
import { discoverGate } from '@/lib/decisions';
import { failSubject } from '@/lib/decisions/receipt';
import type { Verdict } from '@/lib/decisions/types';
import { POST as showcaseRoute } from '@/app/api/showcases/route';
import { GET as showcasePage } from '@/app/showcase/[universeId]/route';
import { GET as showcasePicture } from '@/app/showcase/[universeId]/cover.jpg/route';
import { GET as collectionPage } from '@/app/showcase/[universeId]/[collectionId]/route';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/artifact-storage', () => ({ artifactFiles: jest.requireActual('../helpers/artifacts-db').fakeFiles }));

it('keeps the migration\'s locks inside the 5 second window and stores who may see each entry and collection', () => {
  const sql = readFileSync('prisma/migrations/20261231120000_showcases/migration.sql', 'utf8').replace(/--[^\n]*/g, '').trim();
  expect(sql).toMatch(/^SET lock_timeout = '5s';/);
  expect(sql).toMatch(/RESET lock_timeout;$/);
  expect(sql.match(/"audience" VARCHAR\(10\) NOT NULL/g)).toHaveLength(2);
});

const tag = randomUUID().slice(0, 8);
type Person = { id: string; uuid: string; email: string; name: string };
const guest = { person: { signedIn: false }, inChat: false };
const view = (user: Person) => ({ person: { signedIn: true, identifier: user.uuid }, inChat: false });
const request = (body: unknown, token = process.env.ADMIN_API_TOKEN) => new NextRequest('https://orbit.example.test/', {
  method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const call = (input: object, person: Person | null) => showcaseRoute(request({ viewer: person ? view(person) : guest, ...input }));
const answer = async (pending: Promise<Response>, expected: number | string = 200) => {
  const response = await pending;
  const result = await response.json();
  expect(expected === 200 ? [response.status, result.error] : result.error).toEqual(expected === 200 ? [200, undefined] : expected);
  return result;
};

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
run('Showcase', () => {
  const people: string[] = [];
  const subjects: string[] = [];
  const itemIds: string[] = [];
  const universes: string[] = [];

  const makePerson = async (name: string) => {
    const user = { id: randomUUID(), uuid: `${name}-${tag}-${people.length}`, name, email: `${name}-${tag}-${people.length}@example.test` };
    await prisma.user.create({ data: user });
    people.push(user.id);
    return user;
  };
  const join = async (universeId: string, person: Person, key?: 'admin' | 'editor') => {
    const role = key ? await prisma.role.findFirstOrThrow({ where: { universeId, key } }) : null;
    await joinUniverse(prisma, { universeId, userId: person.id, worlds: { allWorlds: true, worldIds: [] }, roles: role ? [{ roleId: role.id, scope: { allWorlds: true, worldIds: [] } }] : [] });
  };
  /** A public universe with its owner, and the Showcase opened by them unless asked not to. */
  const universe = async (open = true) => {
    const owner = await makePerson('Owner');
    const row = await prisma.universe.create({ data: { slug: `show-${tag}-${universes.length}`, name: 'Oasis', ownerId: owner.id, isPublic: true } });
    universes.push(row.id);
    await ensureBuiltInRoles(prisma, row.id);
    if (open) await answer(call({ action: 'open', universeId: row.id }, owner));
    return { id: row.id, slug: row.slug, owner };
  };
  const list = async (item: ItemRef, owner: Person) => {
    await setOnDiscover(item, { on: true }, owner.id);
    const source = await prisma.discoverItem.findUniqueOrThrow({ where: { artifactId: item.id } });
    itemIds.push(source.id);
    await passCheck(source.id);
  };
  const passCheck = async (itemId: string) => {
    const check = await prisma.discoverListing.findFirstOrThrow({ where: { itemId, state: 'checking' } });
    const result = await acceptCheckResult({ listingId: check.id, epoch: check.epoch, outcome: { kind: 'pass' } },
      new Date(Math.max(Date.now(), check.checkQueuedAt?.getTime() ?? 0) + 1));
    expect(result.accepted).toBe(true);
  };
  /** A page of this person's, on Discover unless asked not to. */
  const work = async (owner: Person, listed = true, title = 'Pixel Quiz') => {
    const row = await prisma.artifact.create({ data: {
      ownerId: owner.id, makerBotId: 'not-public-' + tag, makerName: 'Brick', title: 'Draft title', kind: 'app',
      openScope: listed ? 'link' : 'me', publishedVersion: listed ? 1 : null, publishedTitle: listed ? title : null,
      latestVersion: 2, versions: { create: [1, 2].map(number => ({ number, fileKey: randomUUID(), sizeBytes: 10 })) },
    } });
    subjects.push(row.id);
    if (listed) await list({ kind: 'artifact', id: row.id }, owner);
    return row.id;
  };
  const ref = (subjectId: string) => ({ kind: 'artifact' as const, subjectId });
  const get = async (universeId: string, person: Person | null) => (await answer(call({ action: 'get', universeId }, person))).showcase;
  const offer = (universeId: string, person: Person | null, pageId: string, collectionId?: string) =>
    call({ action: 'offer', universeId, ...ref(pageId), ...(collectionId ? { collectionId } : {}) }, person);
  const offered = async (universeId: string, person: Person, pageId: string, collectionId?: string) =>
    (await answer(offer(universeId, person, pageId, collectionId))).showcase;
  const subjectsOf = (rows: { subjectId: string }[]) => rows.map(row => row.subjectId);
  const answerOffer = (universeId: string, person: Person, row: { entryId: string; collectionId: string | null }, add: boolean) =>
    call({ action: 'answer', universeId, entryId: row.entryId, collectionId: row.collectionId, add }, person);
  /** Offered by its maker and added by the owner; returns the entry's id. */
  const put = async (place: { id: string; owner: Person }, maker: Person, pageId: string, collectionId?: string) => {
    await offered(place.id, maker, pageId, collectionId);
    const waiting = (await get(place.id, place.owner)).offered.find((row: { item: { subjectId: string } }) => row.item.subjectId === pageId);
    await answer(answerOffer(place.id, place.owner, waiting, true));
    return waiting.entryId as string;
  };
  /** What the automatic check would answer for words that wait, without a model. */
  const judge = (ref: string, verdict: WordsVerdict = 'public', replace = false) => prisma.$transaction(async tx => {
    const row = ref.startsWith('u:')
      ? await tx.showcase.findUniqueOrThrow({ where: { universeId: ref.slice(2) } })
      : await tx.showcaseCollection.findUniqueOrThrow({ where: { id: ref.slice(2) } });
    return acceptShowcaseWords(tx, ref, row.wordsRevision, verdict, replace);
  });
  const webPage = async (universeId: string, collectionId?: string) => {
    const at = new Request('https://orbit.example.test/');
    const response = collectionId
      ? await collectionPage(at, { params: Promise.resolve({ universeId, collectionId }) })
      : await showcasePage(at, { params: Promise.resolve({ universeId }) });
    return { status: response.status, html: await response.text() };
  };

  const before = { ...process.env };
  beforeAll(() => {
    delete process.env.ADMIN_API_URL;
    delete process.env.NEXT_PUBLIC_API_URL;
    jest.mocked(getSessionUser).mockResolvedValue(null);
  });
  afterAll(async () => {
    process.env = before;
    await prisma.universe.deleteMany({ where: { id: { in: universes } } });
    await prisma.discoverEvent.deleteMany({ where: { OR: [{ itemId: { in: itemIds } }, { actorId: { in: people } }] } });
    await prisma.ban.deleteMany({ where: { userId: { in: people } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.discoverGate.deleteMany({ where: { subjectId: { in: subjects } } });
    await prisma.$disconnect();
  });

  it('is nothing to anyone but its organisers until one of them opens it, and only they can', async () => {
    const place = await universe(false);
    const [admin, editor, member, visitor] = await Promise.all(['Admin', 'Editor', 'Member', 'Visitor'].map(makePerson));
    await join(place.id, admin, 'admin');
    await join(place.id, editor, 'editor');
    await join(place.id, member);
    for (const person of [null, visitor, member]) expect(await get(place.id, person)).toBeNull();
    for (const person of [place.owner, admin, editor]) expect(await get(place.id, person)).toMatchObject({ open: false, organiser: true, entries: [] });
    await answer(call({ action: 'open', universeId: place.id }, member), 'not_found');
    await answer(call({ action: 'open', universeId: place.id }, null), 'not_found');
    await answer(offer(place.id, visitor, await work(visitor)), 'not_found');
    await answer(call({ action: 'open', universeId: place.id }, editor));
    expect(await get(place.id, null)).toMatchObject({ open: true, organiser: false, universeName: 'Oasis', mine: [], offered: [] });
    expect((await answer(call({ action: 'get', roomUrl: `https://play.example.test/@/${place.slug}/w/r` }, null))).showcase.universeId).toBe(place.id);
    expect((await answer(call({ action: 'get', roomUrl: 'https://play.example.test/elsewhere' }, null))).showcase).toBeNull();
    await answer(call({ action: 'get' }, null), 'invalid');
    expect((await call({ action: 'get', universeId: place.id }, null)).status).toBe(200);
    expect((await showcaseRoute(request({ viewer: guest, action: 'get', universeId: place.id }, 'wrong'))).status).toBe(401);
    for (const action of ['close', 'createCollection']) {
      await answer(call({ action, universeId: place.id, ...(action === 'createCollection' ? { title: 'No' } : {}) }, member), 'not_found');
    }
    await answer(call({ action: 'save', universeId: place.id, intro: 'x', entries: [], removed: [], collections: [] }, visitor), 'not_found');
  });

  it('keeps an offer between its maker and the organisers until it is added, and never says who is a member', async () => {
    const place = await universe();
    const [rami, member, other] = await Promise.all(['Rami', 'Member', 'Other'].map(makePerson));
    await join(place.id, member);
    const id = await work(rami);
    const mine = await offered(place.id, rami, id);
    expect(mine.mine).toMatchObject([{ state: 'waiting', collectionId: null, item: { subjectId: id, mine: true } }]);
    expect(mine.offered).toEqual([]);
    for (const person of [null, member, other]) {
      const seen = await get(place.id, person);
      expect([seen.entries, seen.mine, seen.offered]).toEqual([[], [], []]);
    }
    expect((await webPage(place.id)).html).not.toContain('Pixel Quiz');
    const desk = await get(place.id, place.owner);
    expect(subjectsOf(desk.offered.map((row: { item: object }) => row.item))).toEqual([id]);
    await answer(answerOffer(place.id, member, desk.offered[0], true), 'not_found');
    await answer(answerOffer(place.id, rami, desk.offered[0], true), 'not_found');
    await answer(answerOffer(place.id, place.owner, desk.offered[0], true));
    const all = await get(place.id, null);
    expect(all.entries).toMatchObject([{ subjectId: id, title: 'Pixel Quiz', makerName: 'Rami', mine: false }]);
    const said = JSON.stringify(all);
    for (const hidden of [rami.id, rami.email, rami.uuid, member.id, place.owner.id]) expect(said).not.toContain(hidden);
    expect((await webPage(place.id)).html).toContain('Pixel Quiz');
    expect((await get(place.id, rami)).entries).toMatchObject([{ mine: true }]);
  });

  it('takes an offer only from a signed-in person, for their own work that is on Discover, and not from someone banned', async () => {
    const place = await universe();
    const [rami, other, banned] = await Promise.all(['Rami', 'Other', 'Banned'].map(makePerson));
    const id = await work(rami), unlisted = await work(rami, false), theirs = await work(banned);
    await answer(offer(place.id, null, id), 'not_found');
    await answer(offer(place.id, other, id), 'not_listed');
    await answer(offer(place.id, place.owner, id), 'not_listed');
    await answer(offer(place.id, rami, unlisted), 'not_listed');
    await prisma.ban.create({ data: { userId: banned.id, universeId: place.id, isActive: true } });
    await answer(offer(place.id, banned, theirs), 'not_found');
    const choices = await answer(call({ action: 'candidates', universeId: place.id }, rami));
    expect([subjectsOf(choices.items), choices.total]).toEqual([[id], 1]);
    await offered(place.id, rami, id);
    expect(await answer(call({ action: 'candidates', universeId: place.id }, rami))).toMatchObject({ items: [], total: 1 });
    await answer(call({ action: 'candidates', universeId: place.id }, null), 'not_found');
  });

  it('lets the maker take it back or out, tells them plainly when it was not added, and keeps it when they leave', async () => {
    const place = await universe();
    const [rami, other] = await Promise.all(['Rami', 'Other'].map(makePerson));
    await join(place.id, rami);
    const first = await work(rami), second = await work(rami, true, 'Second');
    const waiting = (await offered(place.id, rami, first)).mine[0];
    await answer(call({ action: 'takeBack', universeId: place.id, entryId: waiting.entryId }, other), 'not_found');
    await answer(call({ action: 'takeBack', universeId: place.id, entryId: waiting.entryId }, rami));
    expect((await get(place.id, place.owner)).offered).toEqual([]);
    // Taken back since the organiser looked
    await answer(answerOffer(place.id, place.owner, waiting, true), 'not_found');

    const again = (await offered(place.id, rami, first)).mine[0];
    await answer(answerOffer(place.id, place.owner, again, false));
    expect((await get(place.id, rami)).mine).toMatchObject([{ state: 'declined' }]);
    expect((await get(place.id, place.owner)).offered).toEqual([]);
    expect((await get(place.id, null)).entries).toEqual([]);
    await answer(answerOffer(place.id, place.owner, again, true), 'changed');

    const entryId = await put(place, rami, second);
    await leaveUniverse(prisma, place.id, rami.id);
    expect(subjectsOf((await get(place.id, null)).entries)).toEqual([second]);
    await answer(call({ action: 'takeOut', universeId: place.id, entryId }, other), 'not_found');
    await answer(call({ action: 'takeOut', universeId: place.id, entryId }, rami));
    expect((await get(place.id, null)).entries).toEqual([]);
  });

  it('shows only the version that is live on Discover: held, switched off and newly published work drops out at once', async () => {
    const place = await universe();
    const rami = await makePerson('Rami');
    const id = await work(rami);
    await put(place, rami, id);
    const shown = async () => (await get(place.id, null)).entries.map((e: { version: number }) => e.version);
    expect(await shown()).toEqual([1]);
    const item = await prisma.discoverItem.findUniqueOrThrow({ where: { artifactId: id } });
    const listing = await prisma.discoverListing.findFirstOrThrow({ where: { itemId: item.id, state: 'on_discover' } });
    expect(await holdListing(listing.id, NEEDS_CHANGES_REASONS[0], place.owner.id)).toBe(true);
    expect(await shown()).toEqual([]);
    expect((await webPage(place.id)).html).not.toContain('Pixel Quiz');
    await releaseHold(listing.id, place.owner.id);
    if (!(await shown()).length) await passCheck(item.id);
    expect(await shown()).toEqual([1]);

    // A new version is not shown before it is checked, and the old one is not the published one any more
    await prisma.$transaction(async tx => {
      await tx.artifact.update({ where: { id }, data: { publishedVersion: 2, publishedTitle: 'Pixel Quiz Two' } });
      await reconcileDiscover(tx, { kind: 'artifact', id }, { now: new Date() });
    });
    expect(await shown()).toEqual([]);
    await passCheck(item.id);
    expect(await shown()).toEqual([2]);

    await setOnDiscover({ kind: 'artifact', id }, { on: false }, rami.id);
    expect(await shown()).toEqual([]);
    expect((await get(place.id, place.owner)).entries).toMatchObject([{ unavailable: true, title: '' }]);
  });

  it('closes when the universe turns private, shows outsiders nothing, and stays closed until an organiser opens it', async () => {
    const place = await universe();
    const rami = await makePerson('Rami');
    const id = await work(rami), later = await work(rami, true, 'Later');
    const entryId = await put(place, rami, id);
    await prisma.universe.update({ where: { id: place.id }, data: { isPublic: false } });
    for (const person of [null, rami]) expect(await get(place.id, person)).toBeNull();
    expect(await get(place.id, place.owner)).toMatchObject({ membersOnly: true, open: false });
    expect((await webPage(place.id)).status).toBe(404);
    await answer(offer(place.id, rami, later), 'not_found');
    await answer(call({ action: 'open', universeId: place.id }, rami), 'not_found');
    await prisma.universe.update({ where: { id: place.id }, data: { isPublic: true } });
    expect(await get(place.id, rami)).toBeNull();
    expect((await webPage(place.id)).status).toBe(404);
    expect(await get(place.id, place.owner)).toMatchObject({ open: false, entries: [{ subjectId: id }] });
    // The maker can still take their work out of a closed page
    await answer(call({ action: 'takeOut', universeId: place.id, entryId }, rami));
    await answer(call({ action: 'open', universeId: place.id }, place.owner));
    expect(await get(place.id, null)).toMatchObject({ open: true, entries: [] });
    await answer(call({ action: 'close', universeId: place.id }, place.owner));
    expect(await get(place.id, null)).toBeNull();
    expect((await webPage(place.id)).status).toBe(404);
  });

  it('holds named collections: the organisers order and edit them, and a work can be offered for one', async () => {
    const place = await universe();
    const rami = await makePerson('Rami');
    const one = await work(rami, true, 'One'), two = await work(rami, true, 'Two'), three = await work(rami, true, 'Three');
    const made = await answer(call({ action: 'createCollection', universeId: place.id, title: 'Hack weekend', intro: 'Quick ones' }, place.owner));
    const collectionId = made.createdId as string;
    const second = (await answer(call({ action: 'createCollection', universeId: place.id, title: 'Tools' }, place.owner))).createdId as string;
    await judge('g:' + collectionId);
    await judge('g:' + second);
    const a = await put(place, rami, one);
    const b = await put(place, rami, two);
    // Already in the Showcase, offered again for a collection
    const offer1 = await offered(place.id, rami, one, collectionId);
    expect(offer1.mine).toMatchObject([{ collectionId, state: 'waiting' }]);
    expect(offer1.entries.map((e: { subjectId: string }) => e.subjectId)).toEqual([one, two]);
    await answer(answerOffer(place.id, place.owner, { entryId: a, collectionId: null }, true), 'changed');
    await answer(answerOffer(place.id, place.owner, { entryId: a, collectionId }, true));
    // New, offered straight for a collection: saying no to it leaves nothing behind
    const fresh = (await offered(place.id, rami, three, collectionId)).mine[0];
    await answer(answerOffer(place.id, place.owner, fresh, true));
    let seen = await get(place.id, null);
    expect(seen.collections).toMatchObject([{ title: 'Hack weekend', intro: 'Quick ones', entryIds: [a, fresh.entryId] }, { title: 'Tools', entryIds: [] }]);
    expect(subjectsOf(seen.entries)).toEqual([one, two, three]);

    await answer(call({ action: 'save', universeId: place.id, intro: 'Made here', entries: [fresh.entryId, a], removed: [], collections: [second, collectionId] }, place.owner));
    await answer(call({ action: 'saveCollection', universeId: place.id, collectionId, title: 'Weekend', intro: '', entries: [fresh.entryId, b], removed: [a] }, place.owner));
    await judge('u:' + place.id);
    await judge('g:' + collectionId);
    seen = await get(place.id, null);
    expect(seen.intro).toBe('Made here');
    expect(subjectsOf(seen.entries)).toEqual([three, one, two]);
    expect(seen.collections.map((c: { id: string }) => c.id)).toEqual([second, collectionId]);
    expect(seen.collections[1]).toMatchObject({ title: 'Weekend', entryIds: [fresh.entryId, b] });
    const page = await webPage(place.id, collectionId);
    expect([page.status, page.html.includes('Weekend'), page.html.includes('Three'), page.html.includes('>One<')]).toEqual([200, true, true, false]);

    // Another universe's collection and entries cannot be touched from here
    const elsewhere = await universe();
    await answer(offer(elsewhere.id, rami, one, collectionId), 'not_found');
    await answer(call({ action: 'deleteCollection', universeId: elsewhere.id, collectionId }, elsewhere.owner), 'not_found');
    await answer(call({ action: 'takeOut', universeId: elsewhere.id, entryId: a }, elsewhere.owner), 'not_found');
    expect((await webPage(elsewhere.id, collectionId)).status).toBe(404);

    // Work already in the Showcase that waits for this collection, and work that is not: only the second still waits after it goes
    await offered(place.id, rami, two, second);
    await answer(call({ action: 'deleteCollection', universeId: place.id, collectionId: second }, place.owner));
    expect((await get(place.id, place.owner)).offered).toEqual([]);
    expect((await get(place.id, rami)).mine).toEqual([]);
    const four = await work(rami, true, 'Four');
    await offered(place.id, rami, four, collectionId);
    await answer(call({ action: 'deleteCollection', universeId: place.id, collectionId }, place.owner));
    expect((await get(place.id, place.owner)).offered).toMatchObject([{ collectionId: null, item: { subjectId: four } }]);
    expect((await webPage(place.id, collectionId)).status).toBe(404);
    expect(subjectsOf((await get(place.id, null)).entries)).toEqual([three, one, two]);
  });

  it('refuses past its limits, and does not let work that no longer exists fill it', async () => {
    const place = await universe();
    const rami = await makePerson('Rami');
    const id = await work(rami), own = await work(place.owner);
    const rows = (count: number, data: object) => prisma.showcaseEntry.createMany({
      data: Array.from({ length: count }, () => ({ universeId: place.id, kind: 'artifact', subjectId: randomUUID(), makerId: rami.id, ...data })),
    });
    await rows(MAX_WAITING, { offer: 'waiting' });
    await offered(place.id, rami, id);
    expect(await prisma.showcaseEntry.count({ where: { universeId: place.id } })).toBe(1);
    await rows(SHOWCASE_SIZE, { addedAt: new Date() });
    await offered(place.id, place.owner, own);
    expect(await prisma.showcaseEntry.count({ where: { universeId: place.id, addedAt: { not: null } } })).toBe(1);
    // Work that is still there does count, shown or not
    await prisma.showcaseEntry.deleteMany({ where: { universeId: place.id } });
    const hidden = Array.from({ length: SHOWCASE_SIZE }, () => ({ id: randomUUID(), ownerId: rami.id, makerBotId: 'not-public-' + tag, makerName: 'Brick', title: 'Kept', kind: 'app' }));
    await prisma.artifact.createMany({ data: hidden });
    await prisma.showcaseEntry.createMany({ data: hidden.map(row => ({ universeId: place.id, kind: 'artifact', subjectId: row.id, makerId: rami.id, addedAt: new Date() })) });
    await answer(offer(place.id, place.owner, own), 'full');
    await prisma.artifact.deleteMany({ where: { id: { in: hidden.map(row => row.id) } } });
  });

  it('shows organisers\' words to others only once they pass the check, keeping what passed before while new words are checked', async () => {
    const place = await universe();
    const rami = await makePerson('Rami');
    const id = await work(rami);
    const made = (await answer(call({ action: 'createCollection', universeId: place.id, title: 'Summer', intro: 'Sunny things' }, place.owner))).createdId as string;
    const save = (intro: string) => answer(call({ action: 'save', universeId: place.id, intro, entries: [], removed: [], collections: [] }, place.owner));
    const rename = (title: string, intro = 'Sunny things') =>
      answer(call({ action: 'saveCollection', universeId: place.id, collectionId: made, title, intro, entries: [], removed: [] }, place.owner));
    await save('Made by us');

    // New words are for organisers alone
    const first = await get(place.id, place.owner);
    expect(first).toMatchObject({ intro: 'Made by us', introState: 'checking', collections: [{ title: 'Summer', state: 'checking' }] });
    expect([first.introEarlier, first.collections[0].earlier]).toEqual([undefined, undefined]);
    const hidden = await get(place.id, rami);
    expect([hidden.intro, hidden.introState, hidden.collections]).toEqual(['', undefined, []]);
    expect((await webPage(place.id)).html).not.toMatch(/Summer|Made by us/);
    expect((await webPage(place.id, made)).status).toBe(404);
    await answer(offer(place.id, rami, id, made), 'not_found');
    expect((await pendingShowcaseWords(1000)).filter(ref => ref.endsWith(place.id) || ref.endsWith(made))).toEqual(['g:' + made, 'u:' + place.id]);
    expect(await pendingShowcaseWords(1000, 'u:' + place.id)).not.toContain('g:' + made);

    await judge('g:' + made);
    await judge('u:' + place.id);
    expect(await get(place.id, null)).toMatchObject({ intro: 'Made by us', collections: [{ title: 'Summer', intro: 'Sunny things' }] });
    expect((await webPage(place.id)).html).toContain('Summer');

    // Edited words wait; what passed stays on show
    await rename('Winter');
    await save('Changed');
    expect(await get(place.id, null)).toMatchObject({ intro: 'Made by us', collections: [{ title: 'Summer' }] });
    expect(await get(place.id, place.owner)).toMatchObject({ introEarlier: true, collections: [{ state: 'checking', earlier: true }] });
    await judge('g:' + made, 'needs_changes');
    expect(await get(place.id, place.owner)).toMatchObject({ collections: [{ title: 'Winter', state: 'needs_changes' }] });
    expect(await get(place.id, null)).toMatchObject({ collections: [{ title: 'Summer' }] });
    // Going back to what passed needs no second look, and saving nothing new changes nothing
    await rename('Summer');
    expect((await get(place.id, place.owner)).collections[0].state).toBeUndefined();
    await rename('Summer');
    expect(await judge('g:' + made)).toBe(false);
    await save('');
    expect(await get(place.id, null)).toMatchObject({ intro: '' });
    expect((await get(place.id, place.owner)).introState).toBeUndefined();

    // A second answer that refuses the words on show takes them down
    expect(await judge('g:' + made, 'needs_changes', true)).toBe(true);
    expect((await get(place.id, null)).collections).toEqual([]);

    // Words nobody else could see are not sent anywhere
    await save('Waiting');
    await answer(call({ action: 'close', universeId: place.id }, place.owner));
    expect(await pendingShowcaseWords(1000)).not.toContain('u:' + place.id);
    expect(await showcaseWords(prisma, 'u:' + place.id)).toBeNull();
  });

  it('asks the automatic check about the words, hands its answer back, and asks again after a failure', async () => {
    const place = await universe();
    const made = (await answer(call({ action: 'createCollection', universeId: place.id, title: 'Shore', intro: 'Friday walk' }, place.owner))).createdId as string;
    const ref = 'g:' + made;
    const route = randomUUID(), jobId = randomUUID(), slot = 'discover-check';
    const before = await prisma.decisionSlot.findUnique({ where: { slot } });
    await prisma.decisionSlot.upsert({ where: { slot }, create: { slot, liveRevisionId: route }, update: { liveRevisionId: route } });
    try {
      const loaded = await discoverGate.load(ref, 'live');
      if (!loaded.ok) throw new Error('not_offered_to_the_check');
      expect(JSON.parse(loaded.subject.text)).toEqual({ title: 'Shore', intro: 'Friday walk' });
      const { fingerprint } = loaded.subject;
      const verdict: Verdict = { kind: 'eligible', reasonCode: 'clean', severity: null, shelf: null, retry: false };
      await prisma.decisionJob.create({ data: { id: jobId, dedupeKey: jobId, slot, mode: 'live', subjectRef: ref, fingerprint,
        status: 'running', revisionId: route, claim: 1, verdict: { ...verdict } } });
      await discoverGate.commit({ jobId, claim: 1, slot, subjectRef: ref, fingerprint, revisionId: route, verdict });
      expect((await get(place.id, null)).collections).toMatchObject([{ title: 'Shore' }]);
    } finally {
      await prisma.decisionReceipt.deleteMany({ where: { jobId } });
      await prisma.decisionJob.deleteMany({ where: { id: jobId } });
      if (before) await prisma.decisionSlot.update({ where: { slot }, data: { liveRevisionId: before.liveRevisionId } });
      else await prisma.decisionSlot.delete({ where: { slot } });
    }

    await answer(call({ action: 'saveCollection', universeId: place.id, collectionId: made, title: 'Coast', intro: '', entries: [], removed: [] }, place.owner));
    const now = await discoverGate.recheck(ref, 'live');
    expect(await prisma.$transaction(tx => failSubject(tx, ref, now.fingerprint))).toBe(true);
    expect((await get(place.id, place.owner)).collections).toMatchObject([{ title: 'Coast', state: 'cant_verify' }]);
    expect((await discoverGate.recheck(ref, 'live')).eligible).toBe(false);
    const state = () => prisma.showcaseCollection.findUniqueOrThrow({ where: { id: made }, select: { wordsState: true, wordsRevision: true } });
    await recheckShowcaseWords(1000, async () => true);
    expect(await state()).toMatchObject({ wordsState: 'cant_verify', wordsRevision: 2 });
    await prisma.showcaseCollection.update({ where: { id: made }, data: { wordsUpdatedAt: new Date(Date.now() - 86_400_000) } });
    await recheckShowcaseWords(1000, async () => false);
    expect((await state()).wordsState).toBe('cant_verify');
    await recheckShowcaseWords(1000, async () => true);
    expect(await state()).toEqual({ wordsState: 'checking', wordsRevision: 3 });
  });

  it('calls words the check doubts unverified, not against a rule, asks again, and takes a later answer', async () => {
    const place = await universe();
    const made = (await answer(call({ action: 'createCollection', universeId: place.id, title: 'Cove' }, place.owner))).createdId as string;
    const ref = 'g:' + made;
    const route = randomUUID(), jobId = randomUUID(), slot = 'discover-check';
    const before = await prisma.decisionSlot.findUnique({ where: { slot } });
    await prisma.decisionSlot.upsert({ where: { slot }, create: { slot, liveRevisionId: route }, update: { liveRevisionId: route } });
    const state = () => prisma.showcaseCollection.findUniqueOrThrow({ where: { id: made }, select: { wordsState: true, shownTitle: true } });
    try {
      const loaded = await discoverGate.load(ref, 'live');
      if (!loaded.ok) throw new Error('not_offered_to_the_check');
      const { fingerprint } = loaded.subject;
      const doubt: Verdict = { kind: 'not_listed', reasonCode: 'doubt', severity: null, shelf: null, retry: false };
      await prisma.decisionJob.create({ data: { id: jobId, dedupeKey: jobId, slot, mode: 'live', subjectRef: ref, fingerprint,
        status: 'running', revisionId: route, claim: 1, verdict: { ...doubt } } });
      await discoverGate.commit({ jobId, claim: 1, slot, subjectRef: ref, fingerprint, revisionId: route, verdict: doubt });
      expect(await state()).toEqual({ wordsState: 'cant_verify', shownTitle: null });
      const pass: Verdict = { kind: 'eligible', reasonCode: 'clean', severity: null, shelf: null, retry: false };
      await prisma.decisionJob.update({ where: { id: jobId }, data: { claim: 2, verdict: { ...pass } } });
      await discoverGate.commit({ jobId, claim: 2, slot, subjectRef: ref, fingerprint, revisionId: route, verdict: pass });
      expect(await state()).toEqual({ wordsState: 'passed', shownTitle: 'Cove' });
      await prisma.decisionJob.update({ where: { id: jobId }, data: { claim: 3, verdict: { ...doubt } } });
      await discoverGate.commit({ jobId, claim: 3, slot, subjectRef: ref, fingerprint, revisionId: route, verdict: doubt });
      expect(await state()).toEqual({ wordsState: 'cant_verify', shownTitle: null });
      await prisma.showcaseCollection.update({ where: { id: made }, data: { wordsUpdatedAt: new Date(Date.now() - 86_400_000) } });
      await recheckShowcaseWords(1000, async () => true);
      expect((await state()).wordsState).toBe('checking');
    } finally {
      await prisma.decisionReceipt.deleteMany({ where: { jobId } });
      await prisma.decisionJob.deleteMany({ where: { id: jobId } });
      if (before) await prisma.decisionSlot.update({ where: { slot }, data: { liveRevisionId: before.liveRevisionId } });
      else await prisma.decisionSlot.delete({ where: { slot } });
    }
  });

  it('leaves the maker and the organisers a nameless place for a work that left Discover, so it can be taken out', async () => {
    const place = await universe();
    const [rami, other] = await Promise.all(['Rami', 'Other'].map(makePerson));
    await join(place.id, other);
    const inside = await work(rami, true, 'Harbour Secret'), asked = await work(rami, true, 'Lagoon Secret');
    const made = (await answer(call({ action: 'createCollection', universeId: place.id, title: 'Water' }, place.owner))).createdId as string;
    await judge('g:' + made);
    const entryId = await put(place, rami, inside, made);
    await offered(place.id, rami, asked);
    for (const id of [inside, asked]) await setOnDiscover({ kind: 'artifact', id }, { on: false }, rami.id);

    for (const person of [null, other]) {
      const seen = await get(place.id, person);
      expect([seen.entries, seen.mine, seen.offered]).toEqual([[], [], []]);
    }
    const desk = await get(place.id, place.owner);
    expect(desk.entries).toMatchObject([{ entryId, unavailable: true, title: '', mine: false }]);
    expect(desk.offered).toMatchObject([{ item: { subjectId: asked, unavailable: true, title: '' } }]);
    expect(JSON.stringify(desk)).not.toContain('Secret');
    const own = await get(place.id, rami);
    expect(own.entries).toMatchObject([{ entryId, unavailable: true, mine: true }]);
    expect(own.mine).toMatchObject([{ item: { unavailable: true } }]);
    expect(await webPage(place.id).then(page => page.html)).not.toContain(inside);

    await answer(answerOffer(place.id, place.owner, desk.offered[0], true), 'changed');
    await answer(call({ action: 'takeBack', universeId: place.id, entryId: own.mine[0].entryId }, rami));
    await answer(call({ action: 'takeOut', universeId: place.id, entryId }, place.owner));
    expect(await prisma.showcaseEntry.count({ where: { universeId: place.id } })).toBe(0);
  });

  it('previews a shared Showcase with the covers of its work, only while it is open', async () => {
    const place = await universe();
    await offered(place.id, place.owner, await work(place.owner));
    const picture = () => showcasePicture(new Request('https://orbit.example.test/'), { params: Promise.resolve({ universeId: place.id }) });
    expect((await webPage(place.id)).html).toContain(`/showcase/${place.id}/cover.jpg?v=`);
    const shown = await picture();
    expect([shown.status, shown.headers.get('content-type')]).toEqual([200, 'image/jpeg']);
    await answer(call({ action: 'close', universeId: place.id }, place.owner));
    expect((await picture()).status).toBe(404);
  });

  it('adds a work named twice in one save once, and reads an identifier two accounts answer to as neither', async () => {
    const place = await universe();
    const rami = await makePerson('Rami');
    const entryId = await put(place, rami, await work(rami));
    const made = (await answer(call({ action: 'createCollection', universeId: place.id, title: 'Twice' }, place.owner))).createdId as string;
    const saved = (await answer(call({ action: 'saveCollection', universeId: place.id, collectionId: made, title: 'Twice', intro: '', entries: [entryId, entryId], removed: [] }, place.owner))).showcase;
    expect(saved.collections[0].entryIds).toEqual([entryId]);

    expect((await get(place.id, place.owner)).organiser).toBe(true);
    const twin = { id: randomUUID(), uuid: randomUUID(), name: 'Twin', email: place.owner.uuid };
    await prisma.user.create({ data: twin });
    people.push(twin.id);
    expect((await get(place.id, place.owner)).organiser).toBe(false);
  });

  it('adds an organiser\'s own work at once, and limits how often one person can offer', async () => {
    const place = await universe();
    const own = await work(place.owner);
    expect((await offered(place.id, place.owner, own)).entries).toHaveLength(1);
    const rami = await makePerson('Rami');
    const id = await work(rami);
    for (let turn = 0; turn < MAX_OFFERS_PER_HOUR; turn++) {
      const waiting = (await offered(place.id, rami, id)).mine[0];
      // Offering again what already waits is not a second offer
      await offered(place.id, rami, id);
      await answer(call({ action: 'takeBack', universeId: place.id, entryId: waiting.entryId }, rami));
    }
    await answer(offer(place.id, rami, id), 'too_many');
  });
});
