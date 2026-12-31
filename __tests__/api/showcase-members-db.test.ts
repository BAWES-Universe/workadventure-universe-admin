/**
 * Run with ROLES_DB_TEST=yes on a throwaway, migrated PostgreSQL database.
 * The members' side of the Showcase: what only members see, at which version, and that nothing reaches more people on its own.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { acceptCheckResult, setOnDiscover, type ItemRef } from '@/lib/discover';
import { createBrick } from '@/lib/brick-create';
import { ensureBuiltInRoles } from '@/lib/roles';
import { joinUniverse, leaveUniverse } from '@/lib/universe-members';
import { pageHash } from '@/lib/library-service';
import { servePassFile } from '@/lib/pass-files';
import { acceptShowcaseWords, pendingShowcaseWords, showcaseWords } from '@/lib/showcase-words';
import { POST as showcaseRoute } from '@/app/api/showcases/route';
import { GET as showcasePage } from '@/app/showcase/[universeId]/route';
import { GET as collectionPage } from '@/app/showcase/[universeId]/[collectionId]/route';
import { GET as coverRoute } from '@/app/showcase/[universeId]/cover.jpg/route';
import { GET as collectionCover } from '@/app/showcase/[universeId]/[collectionId]/cover.jpg/route';
import { fakeFiles } from '../helpers/artifacts-db';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/artifact-storage', () => ({ artifactFiles: jest.requireActual('../helpers/artifacts-db').fakeFiles }));

it('keeps the migration\'s locks inside the 5 second window and closes a Showcase whichever way its universe changes', () => {
  const sql = readFileSync('prisma/migrations/20261231130000_showcase_members/migration.sql', 'utf8').replace(/--[^\n]*/g, '').trim();
  expect(sql).toMatch(/^SET lock_timeout = '5s';/);
  expect(sql).toMatch(/RESET lock_timeout;$/);
  expect(sql).toContain('OLD."is_public" IS DISTINCT FROM NEW."is_public"');
});

const tag = randomUUID().slice(0, 8);
type Person = { id: string; uuid: string; email: string; name: string };
type Item = { entryId: string; subjectId: string; version: number; membersOnly?: boolean; newerVersion?: number; title: string };
const guest = { person: { signedIn: false }, inChat: false };
const view = (user: Person) => ({ person: { signedIn: true, identifier: user.uuid }, inChat: false });
const call = (input: object, person: Person | null) => showcaseRoute(new NextRequest('https://orbit.example.test/', {
  method: 'POST', headers: { authorization: 'Bearer ' + process.env.ADMIN_API_TOKEN, 'content-type': 'application/json' },
  body: JSON.stringify({ viewer: person ? view(person) : guest, ...input }),
}));
const answer = async (pending: Promise<Response>, expected: number | string = 200) => {
  const response = await pending;
  const result = await response.json();
  expect(expected === 200 ? [response.status, result.error] : result.error).toEqual(expected === 200 ? [200, undefined] : expected);
  return result;
};

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
run('Showcase for members', () => {
  const people: string[] = [];
  const subjects: string[] = [];
  const itemIds: string[] = [];
  const universes: string[] = [];
  const bots: string[] = [];

  const makePerson = async (name: string) => {
    const user = { id: randomUUID(), uuid: `${name}-${tag}-${people.length}`, name, email: `${name}-${tag}-${people.length}@example.test` };
    await prisma.user.create({ data: user });
    people.push(user.id);
    return user;
  };
  const join = async (universeId: string, person: Person, key?: 'admin') => {
    const role = key ? await prisma.role.findFirstOrThrow({ where: { universeId, key } }) : null;
    await joinUniverse(prisma, { universeId, userId: person.id, worlds: { allWorlds: true, worldIds: [] }, roles: role ? [{ roleId: role.id, scope: { allWorlds: true, worldIds: [] } }] : [] });
  };
  /** A universe with its owner and one member, its Showcase opened. */
  const universe = async (isPublic = false) => {
    const owner = await makePerson('Owner');
    const member = await makePerson('Member');
    const row = await prisma.universe.create({ data: { slug: `falcon-${tag}-${universes.length}`, name: 'Falcon Team', ownerId: owner.id, isPublic } });
    universes.push(row.id);
    await ensureBuiltInRoles(prisma, row.id);
    await join(row.id, member);
    await answer(call({ action: 'open', universeId: row.id }, owner));
    return { id: row.id, slug: row.slug, owner, member };
  };
  const pageText = (subjectId: string, number: number) => `<h1>${subjectId} version ${number}</h1>`;
  const addVersion = async (artifactId: string, number: number, title: string) => {
    const fileKey = randomUUID();
    await fakeFiles.put(fileKey, pageText(artifactId, number), 'text/html');
    await prisma.artifactVersion.create({ data: { artifactId, number, fileKey, sizeBytes: 10, title } });
    await prisma.artifact.update({ where: { id: artifactId }, data: { latestVersion: number, title } });
  };
  const list = async (item: ItemRef, owner: Person) => {
    await setOnDiscover(item, { on: true }, owner.id);
    const source = await prisma.discoverItem.findUniqueOrThrow({ where: { artifactId: item.id } });
    itemIds.push(source.id);
    const check = await prisma.discoverListing.findFirstOrThrow({ where: { itemId: source.id, state: 'checking' } });
    await acceptCheckResult({ listingId: check.id, epoch: check.epoch, outcome: { kind: 'pass' } }, new Date(Math.max(Date.now(), check.checkQueuedAt?.getTime() ?? 0) + 1));
  };
  /** A page of this person's: "Just you" unless listed on Discover. */
  const work = async (owner: Person, title = 'Star Catcher', listed = false) => {
    const row = await prisma.artifact.create({ data: {
      ownerId: owner.id, makerBotId: 'not-public-' + tag, makerName: 'Brick', title, kind: 'app',
      openScope: listed ? 'link' : 'me', publishedVersion: listed ? 1 : null, publishedTitle: listed ? title : null, latestVersion: 1,
    } });
    subjects.push(row.id);
    await addVersion(row.id, 1, title);
    if (listed) await list({ kind: 'artifact', id: row.id }, owner);
    return row.id;
  };
  const get = async (universeId: string, person: Person | null) => (await answer(call({ action: 'get', universeId }, person))).showcase;
  const offer = (universeId: string, person: Person | null, pageId: string, collectionId?: string, extra: object = {}) =>
    call({ action: 'offer', universeId, kind: 'artifact', subjectId: pageId, ...(collectionId ? { collectionId } : {}), ...extra }, person);
  const create = async (place: { id: string; owner: Person }, title: string, audience?: 'anyone' | 'members') =>
    (await answer(call({ action: 'createCollection', universeId: place.id, title, ...(audience ? { audience } : {}) }, place.owner))).createdId as string;
  const judge = (ref: string) => prisma.$transaction(async tx => {
    const row = ref.startsWith('u:')
      ? await tx.showcase.findUniqueOrThrow({ where: { universeId: ref.slice(2) } })
      : await tx.showcaseCollection.findUniqueOrThrow({ where: { id: ref.slice(2) } });
    return acceptShowcaseWords(tx, ref, row.wordsRevision, 'public', false);
  });
  const addOffer = async (place: { id: string; owner: Person }, pageId: string) => {
    const waiting = (await get(place.id, place.owner)).offered.find((row: { item: Item }) => row.item.subjectId === pageId);
    await answer(call({ action: 'answer', universeId: place.id, entryId: waiting.entryId, collectionId: waiting.collectionId, add: true }, place.owner));
    return waiting.entryId as string;
  };
  const put = async (place: { id: string; owner: Person }, maker: Person, pageId: string, collectionId?: string) => {
    await answer(offer(place.id, maker, pageId, collectionId));
    return addOffer(place, pageId);
  };
  const webPage = async (universeId: string, collectionId?: string) => {
    const at = new Request('https://orbit.example.test/');
    const response = collectionId
      ? await collectionPage(at, { params: Promise.resolve({ universeId, collectionId }) })
      : await showcasePage(at, { params: Promise.resolve({ universeId }) });
    return { status: response.status, html: await response.text() };
  };
  /** What a chat app would fetch as the picture of a shared link. */
  const preview = async (universeId: string, collectionId?: string) => {
    const at = new Request('https://orbit.example.test/');
    const response = collectionId
      ? await collectionCover(at, { params: Promise.resolve({ universeId, collectionId }) })
      : await coverRoute(at, { params: Promise.resolve({ universeId }) });
    return [response.status, response.headers.get('content-type')];
  };
  const noPicture = [404, null];
  const open = (universeId: string, person: Person | null, entryId: string) => call({ action: 'openEntry', universeId, entryId }, person);
  const served = (url: string, cookies: string | null = null) => {
    const [, , , , token, number, name] = new URL(url).href.split('/');
    return servePassFile({ token, number, name, cookies, fetchDest: 'iframe', range: null });
  };

  const before = { ...process.env };
  beforeAll(() => {
    delete process.env.ADMIN_API_URL;
    process.env.NEXT_PUBLIC_API_URL = 'https://orbit.example.test';
    jest.mocked(getSessionUser).mockResolvedValue(null);
  });
  afterAll(async () => {
    process.env = before;
    await prisma.libraryPlatformRemoval.deleteMany({ where: { universeId: { in: universes } } });
    await prisma.universe.deleteMany({ where: { id: { in: universes } } });
    await prisma.discoverEvent.deleteMany({ where: { OR: [{ itemId: { in: itemIds } }, { actorId: { in: people } }] } });
    await prisma.ban.deleteMany({ where: { userId: { in: people } } });
    await prisma.bot.deleteMany({ where: { id: { in: bots } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.discoverGate.deleteMany({ where: { subjectId: { in: subjects } } });
    await prisma.$disconnect();
  });

  it('is for current members alone in a private universe: everyone else gets the same nothing, on screen and on the web', async () => {
    const place = await universe();
    const [visitor, banned, removed] = await Promise.all(['Visitor', 'Banned', 'Removed'].map(makePerson));
    await join(place.id, banned);
    await join(place.id, removed);
    const id = await work(place.member);
    const entryId = await put(place, place.member, id);
    await prisma.ban.create({ data: { userId: banned.id, universeId: place.id, isActive: true } });
    await leaveUniverse(prisma, place.id, removed.id);
    for (const person of [null, visitor, banned, removed]) {
      expect(await get(place.id, person)).toBeNull();
      expect((await answer(call({ action: 'get', roomUrl: `https://play.example.test/@/${place.slug}/w/r` }, person))).showcase).toBeNull();
      await answer(open(place.id, person, entryId), 'not_found');
      await answer(offer(place.id, person, id), 'not_found');
      await answer(call({ action: 'candidates', universeId: place.id }, person), 'not_found');
    }
    expect((await webPage(place.id)).status).toBe(404);
    expect(await preview(place.id)).toEqual(noPicture);
    expect((await webPage(place.id)).html).not.toContain('Falcon');
    expect(await get(place.id, place.member)).toMatchObject({ membersOnly: true, entries: [{ subjectId: id, membersOnly: true, makerName: 'Member' }] });
  });

  it('takes any creation of the maker\'s own for members, at the version offered, until its maker moves it on', async () => {
    const place = await universe();
    const other = await makePerson('Other');
    await join(place.id, other);
    const hidden = await work(place.member, 'Star Catcher');
    const listed = await work(place.member, 'Pixel Kitchen', true);
    const choices = await answer(call({ action: 'candidates', universeId: place.id }, place.member));
    expect(choices.total).toBe(2);
    expect(choices.items.find((one: Item) => one.subjectId === hidden)).toMatchObject({ onDiscover: false, justYou: true });
    expect(choices.items.find((one: Item) => one.subjectId === listed)).toMatchObject({ onDiscover: true });
    // Someone else's work, and a screen that said "anyone" for what only members would see
    await answer(offer(place.id, other, hidden), 'not_found');
    await answer(offer(place.id, place.member, hidden, undefined, { audience: 'anyone' }), 'changed');
    const entryId = await put(place, place.member, hidden);
    // Not put on Discover, and no Library copy
    expect(await prisma.discoverItem.count({ where: { artifactId: hidden } })).toBe(0);
    expect(await prisma.libraryItem.count({ where: { universeId: place.id } })).toBe(0);

    await addVersion(hidden, 2, 'Star Catcher Two');
    const seen = async (person: Person) => ((await get(place.id, person)).entries as Item[]).find(one => one.entryId === entryId);
    expect(await seen(other)).toMatchObject({ version: 1, title: 'Star Catcher' });
    expect((await seen(other))!.newerVersion).toBeUndefined();
    expect(await seen(place.member)).toMatchObject({ version: 1, newerVersion: 2 });

    const first = (await answer(open(place.id, other, entryId))).opened;
    expect(first).toMatchObject({ version: 1, title: 'Star Catcher', kind: 'app' });
    const page = await served(first.url);
    expect(String(page.body)).toContain(`${hidden} version 1`);
    expect(page.headers['Cache-Control']).toBe('private, no-store');
    // Tied to the browser that asked first
    await expect(served(first.url)).rejects.toMatchObject({ code: 'opened_elsewhere' });
    const cookie = page.headers['Set-Cookie'].split(';')[0];
    expect((await served(first.url, cookie)).status).toBe(200);

    await answer(call({ action: 'update', universeId: place.id, entryId }, other), 'not_found');
    await answer(call({ action: 'update', universeId: place.id, entryId }, place.owner), 'not_found');
    await answer(call({ action: 'update', universeId: place.id, entryId }, place.member));
    expect(await seen(other)).toMatchObject({ version: 2, title: 'Star Catcher Two' });
    // The address made for the old version is finished
    await expect(served(first.url, cookie)).rejects.toMatchObject({ code: 'not_found' });

    const second = (await answer(open(place.id, other, entryId))).opened;
    await leaveUniverse(prisma, place.id, other.id);
    await expect(served(second.url)).rejects.toMatchObject({ code: 'not_found' });
    const third = (await answer(open(place.id, place.owner, entryId))).opened;
    await answer(call({ action: 'takeOut', universeId: place.id, entryId }, place.owner));
    await expect(served(third.url)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('shows a waiting offer to the organisers and its maker only, and lets the organisers look before adding', async () => {
    const place = await universe();
    const other = await makePerson('Other');
    await join(place.id, other);
    const id = await work(place.member);
    const waiting = (await answer(offer(place.id, place.member, id))).showcase.mine[0];
    expect(await get(place.id, other)).toMatchObject({ entries: [], mine: [], offered: [] });
    await answer(open(place.id, other, waiting.entryId), 'not_found');
    expect((await answer(open(place.id, place.owner, waiting.entryId))).opened.version).toBe(1);
    // A closed page is for its organisers and the maker
    await addOffer(place, id);
    await answer(call({ action: 'close', universeId: place.id }, place.owner));
    await answer(open(place.id, other, waiting.entryId), 'not_found');
    await answer(open(place.id, place.member, waiting.entryId));
  });

  it('keeps a member who left out, and still lets them take their work out', async () => {
    const place = await universe();
    const id = await work(place.member);
    const entryId = await put(place, place.member, id);
    expect((await answer(call({ action: 'left' }, place.member))).left).toEqual([]);
    await leaveUniverse(prisma, place.id, place.member.id);
    expect(await get(place.id, place.member)).toBeNull();
    // It stays
    expect((await get(place.id, place.owner)).entries).toHaveLength(1);
    expect((await answer(call({ action: 'left' }, place.member))).left).toEqual([
      { universeId: place.id, universeName: 'Falcon Team', entryId, kind: 'artifact', title: 'Star Catcher', artifactKind: 'app' },
    ]);
    await answer(call({ action: 'update', universeId: place.id, entryId }, place.member), 'not_found');
    await answer(call({ action: 'left' }, null), 'not_found');
    await answer(call({ action: 'takeOut', universeId: place.id, entryId }, place.member));
    expect((await get(place.id, place.owner)).entries).toEqual([]);
  });

  it('gives a private universe an "Anyone" collection that names nothing of it and takes only what is on Discover', async () => {
    const place = await universe();
    const outsider = await makePerson('Outsider');
    const hidden = await work(place.member, 'Trip notes');
    const listed = await work(place.member, 'Pixel Kitchen', true);
    const open_ = await create(place, 'Our open games', 'anyone');
    const inside = await create(place, 'Demo Night');
    expect((await get(place.id, place.member)).collections.map((c: { audience: string }) => c.audience)).toEqual(['members']);
    // "Anyone" words are checked in a private universe too; members' words never are
    expect(await pendingShowcaseWords(1000)).toEqual(expect.arrayContaining(['g:' + open_]));
    expect(await pendingShowcaseWords(1000)).not.toContain('g:' + inside);
    expect(await showcaseWords(prisma, 'g:' + inside)).toBeNull();
    expect(await showcaseWords(prisma, 'u:' + place.id)).toBeNull();
    await answer(call({ action: 'save', universeId: place.id, intro: 'Secret plans', entries: [], removed: [], collections: [] }, place.owner));
    expect(await showcaseWords(prisma, 'u:' + place.id)).toBeNull();
    expect(await get(place.id, place.member)).toMatchObject({ intro: 'Secret plans', collections: [{ title: 'Demo Night' }] });
    expect((await get(place.id, place.owner)).introState).toBeUndefined();
    expect((await webPage(place.id, open_)).status).toBe(404);
    await judge('g:' + open_);

    await answer(offer(place.id, place.member, hidden, open_), 'not_listed');
    await put(place, place.member, listed, open_);
    const choices = await answer(call({ action: 'candidates', universeId: place.id, collectionId: open_ }, place.member));
    expect(choices.items).toEqual([]);

    const page = await webPage(place.id, open_);
    expect(page.status).toBe(200);
    expect(page.html).toContain('Our open games');
    expect(page.html).toContain('Pixel Kitchen');
    for (const secret of ['Falcon', place.slug, 'Secret plans', 'Demo Night', 'Offer your work', 'showcase=']) expect(page.html).not.toContain(secret);
    expect((await webPage(place.id)).status).toBe(404);
    expect((await webPage(place.id, inside)).status).toBe(404);
    // Its link previews with its own covers; the universe's page and a members collection have no picture at all
    expect(page.html).toContain(`/showcase/${place.id}/${open_}/cover.jpg?v=`);
    expect(await preview(place.id, open_)).toEqual([200, 'image/jpeg']);
    expect(await preview(place.id)).toEqual(noPicture);
    expect(await preview(place.id, inside)).toEqual(noPicture);
    await answer(offer(place.id, outsider, await work(outsider, 'Mine', true), open_), 'not_found');

    // A members-only work offered to "Anyone" stays members-only until an organiser adds it, then follows Discover
    const both = await work(place.member, 'Color Catch', true);
    await addVersion(both, 2, 'Color Catch draft');
    const entryId = await put(place, place.member, both);
    const entry = async () => ((await get(place.id, place.owner)).entries as Item[]).find(one => one.entryId === entryId);
    expect(await entry()).toMatchObject({ membersOnly: true, version: 2 });
    await answer(call({ action: 'saveCollection', universeId: place.id, collectionId: open_, title: 'Our open games', intro: '', entries: [entryId], removed: [] }, place.owner));
    expect((await webPage(place.id, open_)).html).not.toContain('Color Catch');
    const wider = (await answer(offer(place.id, place.member, both, open_))).showcase;
    expect(wider.mine[0].item).toMatchObject({ version: 1, title: 'Color Catch' });
    expect(await entry()).toMatchObject({ membersOnly: true, version: 2 });
    expect((await webPage(place.id, open_)).html).not.toContain('Color Catch');
    await addOffer(place, both);
    expect((await entry())!.membersOnly).toBeUndefined();
    expect((await entry())!.version).toBe(1);
    expect((await webPage(place.id, open_)).html).toContain('Color Catch');
  });

  it('never shows a members-only entry or collection of a public universe to anyone else, counted or named', async () => {
    const place = await universe(true);
    const visitor = await makePerson('Visitor');
    const hidden = await work(place.member, 'Trip notes');
    const listed = await work(place.member, 'Pixel Kitchen', true);
    const team = await create(place, 'Team only', 'members');
    await answer(offer(place.id, visitor, await work(visitor), team), 'not_found');
    await put(place, place.member, hidden, team);
    await put(place, place.member, listed);
    for (const person of [null, visitor]) {
      const seen = await get(place.id, person);
      expect(seen).toMatchObject({ membersOnly: false, collections: [] });
      expect(seen.entries.map((one: Item) => one.subjectId)).toEqual([listed]);
    }
    const page = await webPage(place.id);
    expect(page.html).toContain('Pixel Kitchen');
    for (const secret of ['Trip notes', 'Team only']) expect(page.html).not.toContain(secret);
    expect((await webPage(place.id, team)).status).toBe(404);
    expect(await preview(place.id, team)).toEqual(noPicture);
    expect(await get(place.id, place.member)).toMatchObject({ collections: [{ title: 'Team only', audience: 'members' }], entries: { length: 2 } });
    expect(await pendingShowcaseWords(1000)).not.toContain('g:' + team);
    // Anyone still offers to the public page, member or not
    await answer(offer(place.id, visitor, await work(visitor, 'Open one', true)));
    // A members-only entry cannot be slipped into an "Anyone" collection by an organiser
    const anyone = await create(place, 'For all');
    const entryId = ((await get(place.id, place.owner)).entries as Item[]).find(one => one.subjectId === hidden)!.entryId;
    await answer(call({ action: 'saveCollection', universeId: place.id, collectionId: anyone, title: 'For all', intro: '', entries: [entryId], removed: [] }, place.owner));
    await judge('g:' + anyone);
    expect((await webPage(place.id, anyone)).html).not.toContain('Trip notes');
    // With nothing for anyone in it, a page has no picture, whatever its members see
    expect((await webPage(place.id, anyone)).html).not.toContain('cover.jpg?v=');
    expect(await preview(place.id, anyone)).toEqual(noPicture);
  });

  it('closes whichever way the universe changes, and what was for members stays for members when it opens again', async () => {
    const place = await universe();
    const id = await work(place.member);
    await put(place, place.member, id);
    await prisma.universe.update({ where: { id: place.id }, data: { isPublic: true } });
    for (const person of [null, place.member]) expect(await get(place.id, person)).toBeNull();
    expect((await webPage(place.id)).status).toBe(404);
    await answer(call({ action: 'open', universeId: place.id }, place.owner));
    expect(await get(place.id, null)).toMatchObject({ membersOnly: false, entries: [] });
    expect((await webPage(place.id)).html).not.toContain('Star Catcher');
    expect((await get(place.id, place.member)).entries).toMatchObject([{ subjectId: id, membersOnly: true }]);
    await prisma.universe.update({ where: { id: place.id }, data: { isPublic: false } });
    expect(await get(place.id, place.member)).toBeNull();
    expect((await get(place.id, place.owner)).open).toBe(false);
  });

  it('keeps out a page the Universe team removed from this universe, and a work that is gone', async () => {
    const place = await universe();
    const id = await work(place.member), gone = await work(place.member, 'Gone');
    const entryId = await put(place, place.member, id);
    const second = await put(place, place.member, gone);
    const opened = (await answer(open(place.id, place.member, entryId))).opened;
    await prisma.libraryPlatformRemoval.create({ data: {
      itemId: randomUUID(), universeId: place.id, title: 'Star Catcher', reason: 'Not allowed', contentHashes: [pageHash(pageText(id, 1))],
      removedAt: new Date(), removedById: place.owner.id,
    } });
    await prisma.artifact.delete({ where: { id: gone } });
    // The maker and the organisers keep a nameless place for each, to take it out
    const nameless = { unavailable: true, title: '', membersOnly: true };
    for (const person of [place.member, place.owner]) {
      const seen = await get(place.id, person);
      expect(seen.entries).toMatchObject([{ entryId, ...nameless }, { entryId: second, ...nameless }]);
      expect(JSON.stringify(seen)).not.toContain('Star Catcher');
    }
    await answer(open(place.id, place.member, entryId), 'not_found');
    await answer(open(place.id, place.member, second), 'not_found');
    await expect(served(opened.url)).rejects.toMatchObject({ code: 'not_found' });
    await answer(call({ action: 'takeOut', universeId: place.id, entryId }, place.member));
    await answer(offer(place.id, place.member, id), 'removed');
  });

  it('adds to another members collection exactly the version the maker and the organiser looked at', async () => {
    const place = await universe();
    const id = await work(place.member);
    const entryId = await put(place, place.member, id);
    const night = await create(place, 'Demo Night');
    await addVersion(id, 2, 'Star Catcher Two');
    const choice = (await answer(call({ action: 'candidates', universeId: place.id, collectionId: night }, place.member))).items[0];
    expect(choice).toMatchObject({ subjectId: id, version: 2 });
    await answer(offer(place.id, place.member, id, night, { audience: 'members', version: choice.version }));
    expect((await get(place.id, place.owner)).offered[0].item).toMatchObject({ version: 2, title: 'Star Catcher Two' });
    await addOffer(place, id);
    expect((await get(place.id, place.owner)).entries).toMatchObject([{ entryId, version: 2 }]);
    expect((await get(place.id, place.owner)).collections[0].entryIds).toEqual([entryId]);
  });

  it('keeps a newer template version waiting where the organiser can see it', async () => {
    const place = await universe();
    const brick = await createBrick({ ownerId: place.member.id, name: 'Coach', description: 'Quiz', characterTextureId: 'brick-red', chatInstructions: 'Private', hello: 'Hi' });
    bots.push(brick.id);
    const template = await prisma.brickTemplate.create({ data: { makerId: place.member.id, botId: brick.id, versions: { create: { number: 1, name: 'Team coach', contentHash: randomUUID() } } } });
    subjects.push(template.id);
    const offerIt = (collectionId?: string) => call({ action: 'offer', universeId: place.id, kind: 'brick_template', subjectId: template.id, ...(collectionId ? { collectionId } : {}) }, place.member);
    await answer(offerIt());
    await addOffer(place, template.id);
    const night = await create(place, 'Demo Night');
    await prisma.brickTemplateVersion.create({ data: { templateId: template.id, number: 2, name: 'Team coach two', contentHash: randomUUID() } });
    await prisma.brickTemplate.update({ where: { id: template.id }, data: { currentVersion: 2 } });
    await answer(offerIt(night));
    expect((await get(place.id, place.owner)).offered).toMatchObject([{ collectionId: night, item: { version: 2, title: 'Team coach two' } }]);
    await addOffer(place, template.id);
    expect((await get(place.id, place.owner)).entries).toMatchObject([{ kind: 'brick_template', version: 2 }]);
  });

  it('offers to a members collection, at its live version, what is already there for anyone', async () => {
    const place = await universe(true);
    const id = await work(place.member, 'Color Catch', true);
    const entryId = await put(place, place.member, id);
    const team = await create(place, 'Team only', 'members');
    await addVersion(id, 2, 'Color Catch draft');
    const choice = (await answer(call({ action: 'candidates', universeId: place.id, collectionId: team }, place.member))).items[0];
    expect(choice).toMatchObject({ subjectId: id, version: 1, title: 'Color Catch', onDiscover: true });
    await answer(offer(place.id, place.member, id, team, { audience: 'members', version: choice.version }));
    expect((await answer(call({ action: 'candidates', universeId: place.id, collectionId: team }, place.member))).items).toEqual([]);
    const waiting = (await get(place.id, place.owner)).offered[0].item;
    expect(waiting).toMatchObject({ version: 1, title: 'Color Catch' });
    expect(waiting.membersOnly).toBeUndefined();
    await addOffer(place, id);
    const view = await get(place.id, place.member);
    expect(view.entries).toMatchObject([{ entryId, version: 1, title: 'Color Catch' }]);
    expect(view.collections[0].entryIds).toEqual([entryId]);
    expect((await get(place.id, null)).entries).toMatchObject([{ entryId, version: 1 }]);
  });

  it('shows a members-only Brick template at its newest version only, and waits for its maker after a newer one', async () => {
    const place = await universe();
    const brick = await createBrick({ ownerId: place.member.id, name: 'Coach', description: 'Quiz', characterTextureId: 'brick-red', chatInstructions: 'Private', hello: 'Hi' });
    bots.push(brick.id);
    const template = await prisma.brickTemplate.create({ data: { makerId: place.member.id, botId: brick.id, versions: { create: { number: 1, name: 'Team coach', contentHash: randomUUID() } } } });
    subjects.push(template.id);
    await answer(call({ action: 'offer', universeId: place.id, kind: 'brick_template', subjectId: template.id }, place.member));
    const waiting = (await get(place.id, place.owner)).offered[0];
    await answer(call({ action: 'answer', universeId: place.id, entryId: waiting.entryId, collectionId: null, add: true }, place.owner));
    expect((await get(place.id, place.owner)).entries).toMatchObject([{ kind: 'brick_template', version: 1, title: 'Team coach', membersOnly: true }]);
    await prisma.brickTemplateVersion.create({ data: { templateId: template.id, number: 2, name: 'Team coach two', contentHash: randomUUID() } });
    await prisma.brickTemplate.update({ where: { id: template.id }, data: { currentVersion: 2 } });
    expect((await get(place.id, place.owner)).entries).toEqual([]);
    expect((await get(place.id, place.member)).entries).toMatchObject([{ version: 1, newerVersion: 2 }]);
    await answer(call({ action: 'update', universeId: place.id, entryId: waiting.entryId }, place.member));
    expect((await get(place.id, place.owner)).entries).toMatchObject([{ version: 2, title: 'Team coach two' }]);
  });
});
