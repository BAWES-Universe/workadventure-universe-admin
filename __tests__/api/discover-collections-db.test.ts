/**
 * Run with ROLES_DB_TEST=yes on a throwaway, migrated PostgreSQL database.
 * All routes, collection decisions and listing transitions here use real rows.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { orderedPair } from '@/lib/friends';
import { acceptCheckResult, reconcileDiscover, setOnDiscover, type ItemRef } from '@/lib/discover';
import { createBrick } from '@/lib/brick-create';
import { deleteArtifact, openArtifact, openByLink } from '@/lib/artifact-service';
import { POST as profileRoute } from '@/app/api/daily-publishing/profile/route';
import { publicPins, savePin } from '@/lib/daily-publishing/read';
import { acceptCollectionCheck, collectionCheckSubject, COLLECTION_SIZE, MAX_COLLECTIONS } from '@/lib/discover-collections';
import { addressFrom, ensureMakerPage, handle, MAX_RESERVED_HANDLES, runMakerPageStep } from '@/lib/discover-makers';
import { POST as collectionRoute } from '@/app/api/collections/route';
import { POST as makerRoute } from '@/app/api/makers/route';
import { POST as adminRoute } from '@/app/api/admin/discover/collections/route';
import { GET as makerPage } from '@/app/makers/[handle]/route';
import { GET as collectionPage } from '@/app/collections/[id]/route';
import { GET as ownProfile, PUT as saveOwnProfile } from '@/app/api/admin/profile/route';

jest.mock('@/lib/auth-session', () => {
  const getSessionUser = jest.fn();
  return { getSessionUser, requireSession: async (request: unknown) => {
    const user = await getSessionUser(request);
    if (!user) throw new Error('Unauthorized');
    return user;
  } };
});
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

it('keeps locking statements inside the 5 second migration window', () => {
  const sql = readFileSync('prisma/migrations/20261217120000_discover_collections/migration.sql', 'utf8').replace(/--[^\n]*/g, '').trim();
  expect(sql).toMatch(/^SET lock_timeout = '5s';/);
  expect(sql).toMatch(/RESET lock_timeout;$/);
  expect(sql.match(/lock_timeout/g)).toHaveLength(2);
});

it('changes only the trigger function in migration 254, so it needs no lock window and touches no table', () => {
  const sql = readFileSync('prisma/migrations/20261217121000_discover_collections_keep_curated/migration.sql', 'utf8').replace(/--[^\n]*/g, '').trim();
  expect(sql).toMatch(/^CREATE OR REPLACE FUNCTION "remove_discover_galleries"\(\)/);
  expect(sql.match(/\b(ALTER|DROP|INSERT|UPDATE)\b/g)).toBeNull();
  expect(sql).toContain('AND NOT "curated"');
});

it('states in the release guide that an Orbit from before 254 still hides a public curated shelf of a banned or deleted creator', () => {
  const guide = readFileSync('docs/RELEASE-0.5.0-MIGRATIONS.md', 'utf8');
  expect(guide).toContain('filters every collection by its owner\'s account, curated shelves too');
  expect(guide).toContain('**in the public state** whose recorded creator is banned or deleted is hidden from visitors');
  // A handle that was given up stays the account's own, and what an older Orbit does meanwhile is said
  expect(guide).toContain('while a handle stays reserved for its account, its maker address must not show another account');
  expect(guide).not.toContain('must never start to show another account');
  expect(guide).toContain('it never takes a live page away from an account to give it back');
  expect(guide).toContain('a claim of a handle that is kept for another account is refused (`handle_taken`)');
  expect(guide).toContain('an Orbit from before 255 neither writes nor checks these rows');
  // No manual undo that would let a deleted creator take their curated shelves with them
  expect(guide).toContain('Do **not** put 253\'s function body back by hand while any curated shelf exists');
  expect(guide).not.toMatch(/To undo it by hand, run the function body of 253/);
});

it('adds only a table nothing else points at and replaces the trigger function in migration 255, so it locks nothing in use', () => {
  const sql = readFileSync('prisma/migrations/20261217122000_discover_handle_reservations/migration.sql', 'utf8').replace(/--[^\n]*/g, '');
  // The only update is the reservation's own date, on conflict, in the new table
  const upsert = /ON CONFLICT \("handle"\) DO UPDATE SET "retired_at" = EXCLUDED\."retired_at" WHERE "discover_handle_reservations"\."user_id" = EXCLUDED\."user_id"; /;
  const flat = sql.replace(/\s+/g, ' ');
  expect(flat).toMatch(upsert);
  expect(flat.replace(upsert, '').match(/\b(ALTER|DROP|UPDATE|DELETE FROM "discover_handle)\b/g)).toBeNull();
  expect(sql).not.toMatch(/REFERENCES|lock_timeout/i);
  expect(sql.match(/CREATE TABLE "([a-z_]+)"/g)).toEqual(['CREATE TABLE "discover_handle_reservations"']);
  // The function is the one of 254 with the reservation written first and the same limit applied, nothing else
  const body = (text: string) => text.replace(/--[^\n]*/g, '').match(/\$\$([\s\S]*?)\$\$/)![1].replace(/\s+/g, ' ').trim();
  const before = readFileSync('prisma/migrations/20261217121000_discover_collections_keep_curated/migration.sql', 'utf8');
  const withoutReservations = body(sql)
    .replace(/INSERT INTO "discover_handle_reservations".*?= EXCLUDED\."user_id"; /, '')
    .replace(/DELETE FROM "discover_handle_reservations".*?LIMIT \d+\); /, '');
  expect(withoutReservations).toBe(body(before));
  // The limit the function applies is the one the application applies
  expect(Number(body(sql).match(/LIMIT (\d+)\)/)![1])).toBe(MAX_RESERVED_HANDLES);
});

it('keeps one full Discover page, with a database guard on positions', () => {
  expect(COLLECTION_SIZE).toBe(100);
  expect(readFileSync('prisma/migrations/20261217120000_discover_collections/migration.sql', 'utf8'))
    .toContain('CHECK ("position" >= 0 AND "position" < 100)');
});

it('normalizes handles and reserves service names and routes', () => {
  expect(handle.parse('Sara-123')).toBe('sara-123');
  expect(handle.parse('a'.repeat(39))).toHaveLength(39);
  for (const name of ['', 'a'.repeat(40), 'a--b', 'a-', '-a', '@sara', 'آية', 'ADMIN', 'sUpPoRT', 'root', 'api', 'universe', 'a/b']) {
    expect(handle.safeParse(name).success).toBe(false);
  }
});

const tag = randomUUID().slice(0, 8);
const people: string[] = [];
const subjects: string[] = [];
const itemIds: string[] = [];
const bots: string[] = [];
const handleName = 'sara-' + tag;
const guest = { person: { signedIn: false }, inChat: false };
type Person = { id: string; uuid: string; email: string; name: string };
let sara: Person, omar: Person;
const makePerson = async (name: string) => {
  const user = { id: randomUUID(), uuid: name + tag, name, email: name + tag + '@example.test' };
  await prisma.user.create({ data: user });
  people.push(user.id);
  return user;
};
const view = (user: Person) => ({ person: { signedIn: true, identifier: user.uuid }, inChat: false });
const request = (body: unknown, token = process.env.ADMIN_API_TOKEN) => new NextRequest('https://orbit.example.test/', {
  method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const collection = (input: object, person: Person | null = sara) =>
  collectionRoute(request({ viewer: person ? view(person) : guest, ...input }));
const maker = (input: object, person: Person | null = sara) =>
  makerRoute(request({ viewer: person ? view(person) : guest, ...input }));
const admin = (input: object) => adminRoute(request(input));
const answer = async (pending: Promise<Response>, expected = 200) => {
  const response = await pending;
  const result = await response.json();
  expect({ status: response.status, error: expected === 200 ? result.error : undefined }).toEqual({ status: expected });
  return result;
};
const create = async (title = 'Game night') => (await answer(collection({ action: 'create', title }))).collection.id as string;
const ref = (subjectId: string) => ({ kind: 'artifact' as const, subjectId });
const add = (id: string, pageId: string) => answer(collection({ id, action: 'add', ...ref(pageId) }));
const live = async (id: string) => (await answer(collection({ id, action: 'get' }, null))).collection;
const mine = async (id: string) => (await answer(collection({ id, action: 'get' }))).collection;
const revision = async (id: string) => (await prisma.discoverCollection.findUniqueOrThrow({ where: { id } })).revision;
const pass = (id: string, revision: number) => prisma.$transaction(tx => acceptCollectionCheck(tx, id, revision, 'public'));

async function list(item: ItemRef, owner: Person) {
  await setOnDiscover(item, { on: true }, owner.id);
  const source = await prisma.discoverItem.findUniqueOrThrow({ where: item.kind === 'artifact' ? { artifactId: item.id } : { brickTemplateId: item.id } });
  itemIds.push(source.id);
  const check = await prisma.discoverListing.findFirstOrThrow({ where: { itemId: source.id, state: 'checking' } });
  const result = await acceptCheckResult({ listingId: check.id, epoch: check.epoch, outcome: { kind: 'pass' } },
    new Date(Math.max(Date.now(), check.checkQueuedAt?.getTime() ?? 0) + 1));
  expect(result.accepted).toBe(true);
}

async function passCheck(artifactId: string) {
  const source = await prisma.discoverItem.findUniqueOrThrow({ where: { artifactId } });
  const check = await prisma.discoverListing.findFirstOrThrow({ where: { itemId: source.id, state: 'checking' } });
  const result = await acceptCheckResult({ listingId: check.id, epoch: check.epoch, outcome: { kind: 'pass' } },
    new Date(Math.max(Date.now(), check.checkQueuedAt?.getTime() ?? 0) + 1));
  expect(result.accepted).toBe(true);
}

/** The signed-in person in Orbit: their profile as its form reads and saves it. */
const signInOnce = (person: Person) => jest.mocked(getSessionUser).mockResolvedValueOnce({ id: person.id, uuid: person.uuid, email: person.email,
  name: person.name, tags: [], isSuperAdmin: false });
/** A save as an editor holding `loaded` sends it. */
const sendProfile = (person: Person, body: object) => {
  signInOnce(person);
  return saveOwnProfile(new NextRequest('https://orbit.example.test/', { method: 'PATCH', body: JSON.stringify(body) }));
};
/** What an editor opened now would hold. */
const loadedProfile = async (person: Person) => {
  const held = await prisma.user.findUniqueOrThrow({ where: { id: person.id }, select: { name: true, visitCard: { select: { bio: true, links: true } } } });
  const page = await prisma.discoverMaker.findUnique({ where: { userId: person.id }, select: { handle: true } });
  return { name: held.name ?? '', bio: held.visitCard?.bio ?? '', links: (held.visitCard?.links ?? []) as object[], address: page?.handle ?? '' };
};
/** A save from an editor that has just been opened. */
const saveProfile = async (person: Person, body: object) => sendProfile(person, { ...body, loaded: await loadedProfile(person) });
const readProfile = async (person: Person) => {
  const { name } = await prisma.user.findUniqueOrThrow({ where: { id: person.id }, select: { name: true } });
  signInOnce({ ...person, name: name! });
  return (await answer(ownProfile(new NextRequest('https://orbit.example.test/'))));
};

/** "Show my name on pages I share" on Orbit's Sharing page. */
const nameSwitch = (userId: string, value: boolean) => prisma.userPreference.upsert({
  where: { userId_key: { userId, key: 'sharing.nameOnPages' } },
  create: { userId, key: 'sharing.nameOnPages', value }, update: { value },
});

async function page(owner: Person, listed = true, makerBotId = 'not-public-' + tag) {
  const row = await prisma.artifact.create({ data: {
    ownerId: owner.id, makerBotId, makerName: 'Brick', title: 'Draft title', kind: 'app',
    openScope: listed ? 'link' : 'me', publishedVersion: listed ? 1 : null, publishedTitle: listed ? 'Pixel Quiz' : null,
    latestVersion: 2, versions: { create: [1, 2].map(number => ({ number, fileKey: randomUUID(), sizeBytes: 10 })) },
  } });
  subjects.push(row.id);
  if (listed) await list({ kind: 'artifact', id: row.id }, owner);
  return row.id;
}
/** The maker chooses one of their published pages as their pin (what Orbit's daily publishing pin route stores). */
async function choosePin(owner: Person, artifactId: string, why = 'An example') {
  const page = await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } });
  await prisma.dailyPublisher.upsert({ where: { userId: owner.id }, create: { userId: owner.id, timeZone: 'UTC' }, update: {} });
  await prisma.dailyProfilePin.upsert({
    where: { userId_artifactId: { userId: owner.id, artifactId } },
    create: { userId: owner.id, artifactId, version: page.publishedVersion!, why, publishedAt: page.publishedAt },
    update: { version: page.publishedVersion!, why, publishedAt: page.publishedAt },
  });
}
const profilePins = async (userId: string) => (await (await profileRoute(request({ userId }))).json()).pins;
async function publish(id: string, publishedVersion: number) {
  await prisma.$transaction(async tx => {
    await tx.artifact.update({ where: { id }, data: { publishedVersion, publishedTitle: 'Game ' + publishedVersion } });
    await reconcileDiscover(tx, { kind: 'artifact', id }, { now: new Date() });
  });
}
const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
run('Discover collections and makers', () => {
  const before = { ...process.env };
  beforeAll(async () => {
    sara = await makePerson('Sara');
    omar = await makePerson('Omar');
    process.env.SUPER_ADMINS = sara.email;
    delete process.env.ADMIN_API_URL;
    delete process.env.NEXT_PUBLIC_API_URL;
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    process.env = before;
    await prisma.bot.deleteMany({ where: { id: { in: bots } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.discoverHandleReservation.deleteMany({ where: { OR: [{ userId: { in: people } }, { handle: { endsWith: tag } }] } });
    await prisma.discoverEvent.deleteMany({ where: { itemId: { in: itemIds } } });
    await prisma.discoverGate.deleteMany({ where: { subjectId: { in: [...subjects, ...bots] } } });
    await prisma.$disconnect();
  });

  it('authenticates the game and refuses guests, forged ownership and forged approval', async () => {
    expect((await makerRoute(request({ action: 'me', viewer: view(sara) }, 'invalid'))).status).toBe(401);
    await answer(collection({ action: 'mine' }, null), 404);
    await answer(maker({ action: 'me' }, null), 404);
    await answer(collection({ action: 'create', ownerId: omar.id, title: 'Secret' }), 400);
    await answer(collection({ action: 'create', curated: true, title: 'Secret' }), 400);
    await answer(collection({ action: 'create', state: 'public', title: 'Secret' }), 400);
    await answer(collection({ action: 'candidates' }), 404);
    expect((await admin({ action: 'mine' })).status).toBe(403);
  });

  it('credits a collection to the name its owner goes by, never to an email, and gives a template row its public line', async () => {
    const owner = await makePerson('Rawan');
    const named = (input: object) => answer(collection(input, owner));
    const id = (await named({ action: 'create', title: 'Friday Arcade' })).collection.id as string;
    const brick = await createBrick({ ownerId: owner.id, name: 'Coach', description: 'Quiz', characterTextureId: 'brick-red', chatInstructions: 'Private text', hello: 'Hi' });
    bots.push(brick.id);
    const tpl = await prisma.brickTemplate.create({ data: { makerId: owner.id, botId: brick.id, versions: { create: {
      number: 1, name: 'Public recipe', description: '  Fast rounds, good for 4 or more\nA second line', contentHash: randomUUID(),
    } } } });
    subjects.push(tpl.id);
    await list({ kind: 'brick_template', id: tpl.id }, owner);
    const added = (await named({ action: 'add', id, kind: 'brick_template', subjectId: tpl.id })).collection;
    expect(added).toMatchObject({ ownerName: 'Rawan', entries: [{ line: 'Fast rounds, good for 4 or more' }] });
    expect(added.ownerPicture.length).toBeGreaterThan(0);
    expect((await named({ action: 'mine' })).collections[0].ownerName).toBe('Rawan');
    const answered = JSON.stringify(added);
    jest.mocked(getSessionUser).mockResolvedValue({ ...sara, isSuperAdmin: true, tags: [] });
    for (const hidden of [owner.id, owner.email, brick.id, 'A second line', 'Private text']) expect(answered).not.toContain(hidden);
    await prisma.user.update({ where: { id: owner.id }, data: { name: 'rawan@example.test' } });
    const unnamed = (await named({ action: 'get', id })).collection;
    expect(unnamed.ownerName).toBeNull();
    expect(unnamed).not.toHaveProperty('ownerPicture');
    const shelf = (await answer(admin({ action: 'create', title: 'Universe picks' }))).collection;
    expect(shelf.ownerName).toBeNull();
    expect(shelf).not.toHaveProperty('ownerPicture');
    await answer(admin({ action: 'delete', id: shelf.id }));
  });

  it('saves everything one Done changed at once, and refuses to save over what changed meanwhile', async () => {
    const one = await page(sara), two = await page(sara), three = await page(sara), id = await create('Arcade');
    await add(id, one);
    await add(id, two);
    const save = (entries: object[], removed: object[] = [], title = 'Friday Arcade') =>
      collection({ action: 'save', id, title, intro: 'Quick games', entries, removed });
    const saved = (await answer(save([{ ...ref(three), add: true }, ref(one)], [ref(two)]))).collection;
    expect(saved).toMatchObject({ title: 'Friday Arcade', intro: 'Quick games', state: 'private' });
    expect(saved.entries.map((e: { subjectId: string }) => e.subjectId)).toEqual([three, one]);
    expect(saved.entries[0].makerPicture.length).toBeGreaterThan(0);
    // Added on another screen since this one was opened: saving would drop it
    await add(id, two);
    await answer(save([ref(one), ref(three)]), 409);
    // Taken out on another screen: saving would bring it back
    await answer(collection({ action: 'remove', id, ...ref(three) }));
    await answer(save([ref(one), ref(two), ref(three)], [], 'Other'), 409);
    expect((await mine(id)).title).toBe('Friday Arcade');
    await answer(save([ref(one), ref(one)], [ref(two)]), 400);
    await answer(collection({ action: 'publish', id }));
    expect((await answer(save([ref(two), ref(one)]))).collection.state).toBe('checking');
    await answer(collection({ action: 'save', id, title: 'x', entries: [ref(one)], removed: [ref(two)] }, omar), 404);
  });

  it('orders private work without widening access, supports many collections, rename, remove and delete', async () => {
    const one = await page(sara, false), two = await page(omar), id = await create(), another = await create('Try next');
    expect((await add(id, one)).collection).toMatchObject({ state: 'private', entries: [{ title: 'Draft title', version: 2 }] });
    await add(another, one);
    await add(id, two);
    expect((await add(id, two)).collection.entries).toHaveLength(2);
    expect((await mine(another)).entries).toHaveLength(1);
    await answer(collection({ action: 'add', id: await createFor(omar), ...ref(one) }, omar), 404);
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: one } })).openScope).toBe('me');
    await answer(collection({ action: 'get', id }, omar), 404);
    await answer(collection({ action: 'delete', id }, omar), 404);
    await answer(collection({ action: 'get', id }, null), 404);
    const response = await collectionPage(new Request('https://orbit.example.test/'), { params: Promise.resolve({ id }) });
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain('Game night');
    await answer(collection({ action: 'reorder', id, order: [ref(two), ref(two)] }), 400);
    await answer(collection({ action: 'reorder', id, order: [ref(two)] }), 400);
    const order = [ref(two), ref(one)];
    const reordered = (await answer(collection({ action: 'reorder', id, order }))).collection;
    expect(reordered.entries.map((e: { title: string }) => e.title)).toEqual(['Pixel Quiz', 'Draft title']);
    await answer(collection({ action: 'rename', id, title: 'New name', intro: 'For Friday' }));
    expect(await mine(id)).toMatchObject({ title: 'New name', intro: 'For Friday' });
    await prisma.artifact.update({ where: { id: two }, data: { openScope: 'me' } });
    expect((await mine(id)).entries[0]).toMatchObject({ title: '', unavailable: true });
    await answer(collection({ action: 'remove', id, ...ref(two) }));
    expect((await mine(id)).entries).toHaveLength(1);
    expect(await answer(collection({ action: 'delete', id }))).toEqual({ deleted: true });
    await answer(collection({ action: 'get', id }), 404);
    expect((await mine(another)).entries).toHaveLength(1);
  });

  it('respects the exact chat, published-only access and privately saving an open draft', async () => {
    const id = await create();
    const other = await page(omar, false);
    await prisma.artifact.update({ where: { id: other }, data: { chatKind: 'dm', chatRef: 'testChat', openScope: 'chat' } });
    const addIn = (chatRef: string) => collectionRoute(request({
      viewer: { ...view(sara), inChat: true, chat: { kind: 'dm', ref: chatRef } },
      action: 'add', id, ...ref(other),
    }));
    await answer(addIn('different'), 404);
    expect((await answer(addIn('testChat'))).collection.entries[0].title).toBe('Draft title');
    expect((await mine(id)).entries[0].unavailable).toBe(true);
    await prisma.artifact.update({ where: { id: other }, data: { openScope: 'link' } });
    expect((await mine(id)).entries[0].unavailable).toBe(true);
    await prisma.artifact.update({ where: { id: other }, data: { publishedVersion: 1, publishedTitle: 'Shared' } });
    expect((await mine(id)).entries[0]).toMatchObject({ title: 'Shared', version: 1 });
    const own = await page(sara);
    await answer(collection({ action: 'add', id, ...ref(own), version: 2 }));
    // The owner's own page is listed at version 1 and has a draft version 2. Saving version 2 keeps the draft the owner can open (its version
    // and title), when it is read straight away and again later, and does not turn into the listed version 1 and its published title.
    expect((await mine(id)).entries[1]).toMatchObject({ subjectId: own, version: 2, title: 'Draft title' });
    expect((await answer(collection({ action: 'get', id }))).collection.entries[1]).toMatchObject({ subjectId: own, version: 2, title: 'Draft title' });
    // Saving the listed version 1 shows version 1 (the one recorded, and the one Make public would send), with the newer version the owner can open said next to it ...
    await answer(collection({ action: 'remove', id, ...ref(own) }));
    await answer(collection({ action: 'add', id, ...ref(own), version: 1 }));
    expect((await mine(id)).entries[1]).toMatchObject({ subjectId: own, version: 1, title: 'Pixel Quiz', newerVersion: 2 });
    expect((await prisma.discoverCollectionEntry.findUniqueOrThrow({ where: { collectionId_kind_subjectId: { collectionId: id, ...ref(own) } } })).version).toBe(1);
    // ... and when the page moves on to version 3, the same: the stored reference stays, and the newer version is the latest one.
    await prisma.artifactVersion.create({ data: { artifactId: own, number: 3, fileKey: randomUUID(), sizeBytes: 10 } });
    await prisma.artifact.update({ where: { id: own }, data: { latestVersion: 3 } });
    expect((await mine(id)).entries[1]).toMatchObject({ subjectId: own, version: 1, title: 'Pixel Quiz', newerVersion: 3 });
    expect((await answer(collection({ action: 'get', id }))).collection.entries[1]).toMatchObject({ version: 1, newerVersion: 3 });
  });

  it('refuses another maker’s listed work, unlisted work, empty publication and ordinary pinning', async () => {
    const id = await create();
    await answer(collection({ action: 'publish', id }), 409);
    await answer(collection({ action: 'pin', id, pinned: true }), 404);
    const another = await page(omar);
    await add(id, another);
    await answer(collection({ action: 'publish', id }), 409);
    await answer(collection({ action: 'remove', id, ...ref(another) }));
    await add(id, await page(sara, false));
    await answer(collection({ action: 'publish', id }), 409);
    expect((await mine(id)).state).toBe('private');
  });

  it('checks the entire selection and rejects a stale approval after edits or withdrawal', async () => {
    const id = await create(), first = await page(sara);
    await add(id, first);
    await answer(collection({ action: 'rename', id, title: 'Quiz', intro: 'Round one' }));
    expect((await answer(collection({ action: 'publish', id }))).collection.state).toBe('checking');
    await answer(collection({ action: 'get', id }, null), 404);
    const rev = await revision(id);
    expect(await prisma.$transaction(tx => collectionCheckSubject(tx, id, rev))).toMatchObject({
      title: 'Quiz', intro: 'Round one', entries: [{ title: 'Pixel Quiz', subjectId: first, version: 1 }],
    });
    await answer(collection({ action: 'rename', id, title: 'Edited' }));
    expect(await pass(id, rev)).toBe(false);
    expect(await pass(id, await revision(id))).toBe(true);
    expect((await live(id)).entries).toHaveLength(1);
    await answer(collection({ action: 'add', id, ...ref(await page(omar)) }), 409);
    await answer(collection({ action: 'rename', id, title: 'Edited again' }));
    await answer(collection({ action: 'get', id }, null), 404);
    const old = await revision(id);
    await answer(collection({ action: 'private', id }));
    expect(await pass(id, old)).toBe(false);
    expect(await pass(id, await revision(id))).toBe(false);
  });

  it('drops D13 immediately, refuses a stale result and a rollback, then rechecks a reviewed replacement', async () => {
    const id = await create(), first = await page(sara), second = await page(sara);
    await add(id, first);
    await add(id, second);
    await answer(collection({ action: 'publish', id }));
    const rev = await revision(id);
    expect(await pass(id, rev)).toBe(true);
    await publish(first, 2);
    expect((await live(id)).entries.map((entry: { subjectId: string }) => entry.subjectId)).toEqual([second]);
    expect(await pass(id, rev)).toBe(false);
    expect((await mine(id)).entries[0]).toMatchObject({ reviewReplacement: true, unavailable: true });
    await list({ kind: 'artifact', id: first }, sara);
    expect((await mine(id)).entries[0]).toMatchObject({ reviewReplacement: true, title: 'Game 2', version: 2 });
    await answer(collection({ action: 'publish', id }), 409);
    await publish(first, 1);
    await list({ kind: 'artifact', id: first }, sara);
    expect((await live(id)).entries).toHaveLength(1);
    const old = await prisma.discoverCollectionEntry.findUniqueOrThrow({
      where: { collectionId_kind_subjectId: { collectionId: id, ...ref(first) } },
    });
    expect((await prisma.discoverListing.findUniqueOrThrow({ where: { id: old.listingId! } })).epoch).not.toBe(old.epoch);
    const shown = (await mine(id)).entries.find((e: { subjectId: string }) => e.subjectId === first);
    const same = { listingId: shown.listingId, epoch: shown.epoch };
    expect(same).toEqual({ listingId: old.listingId, epoch: expect.any(Number) });
    expect(await answer(collection({ action: 'replace', id, ...ref(first), version: 2, ...same }), 409)).toMatchObject({ error: 'changed' });
    // The curator confirmed one exact listing: the listing as it stood before (same version, an older epoch), another listing, or no listing at all is refused
    expect(await answer(collection({ action: 'replace', id, ...ref(first), version: 1, listingId: old.listingId, epoch: shown.epoch + 1 }), 409)).toMatchObject({ error: 'changed' });
    await answer(collection({ action: 'replace', id, ...ref(first), version: 1, listingId: 'another-listing', epoch: shown.epoch }), 409);
    await answer(collection({ action: 'replace', id, ...ref(first), version: 1 }), 409);
    expect((await prisma.discoverCollectionEntry.findUniqueOrThrow({ where: { collectionId_kind_subjectId: { collectionId: id, ...ref(first) } } })).epoch).toBe(old.epoch);
    const result = await answer(collection({ action: 'replace', id, ...ref(first), version: 1, ...same }));
    expect(result.collection.state).toBe('checking');
    expect(await pass(id, await revision(id))).toBe(true);
    expect((await live(id)).entries.map((e: { title: string }) => e.title)).toEqual(['Game 1', 'Pixel Quiz']);
  });

  it('takes the game’s replace request as the game builds it: the listing and epoch of the entry it was shown', async () => {
    const id = await create(), first = await page(sara);
    await add(id, first);
    await answer(collection({ action: 'publish', id }));
    expect(await pass(id, await revision(id))).toBe(true);
    await publish(first, 2);
    await list({ kind: 'artifact', id: first }, sara);
    const [shown] = (await mine(id)).entries;
    expect(shown).toMatchObject({ reviewReplacement: true, version: 2, listingId: expect.any(String), epoch: expect.any(Number) });
    // Game #2293 `collectionRequest({ action: "replace", ... })`: these fields and no others
    const sent = { action: 'replace', id, kind: shown.kind, subjectId: shown.subjectId, version: shown.version, listingId: shown.listingId, epoch: shown.epoch };
    expect((await answer(collection(sent))).collection.state).toBe('checking');
  });

  it('sends a signed-in viewer their own stars with curated and maker lists, and a guest none', async () => {
    const author = await makePerson('Stella');
    const starred = await page(author), plain = await page(author);
    await prisma.artifactStar.create({ data: { userId: omar.id, artifactId: starred } });
    const name = 'stella-' + tag;
    await answer(maker({ action: 'save', handle: name, name: 'Stella', enabled: true }, author));
    const items = async (person: Person | null) => Object.fromEntries(
      (await answer(maker({ action: 'get', handle: name }, person))).maker.items.map((e: { subjectId: string; starred?: boolean }) => [e.subjectId, e.starred]));
    expect(await items(omar)).toEqual({ [starred]: true, [plain]: false });
    expect(await items(null)).toEqual({ [starred]: undefined, [plain]: undefined });

    jest.mocked(getSessionUser).mockResolvedValue({ ...sara, isSuperAdmin: true, tags: [] });
    const { id } = (await answer(admin({ action: 'create', title: 'Starred shelf' }))).collection;
    await answer(admin({ action: 'add', id, ...ref(starred) }));
    await answer(admin({ action: 'publish', id }));
    expect(await pass(id, await revision(id))).toBe(true);
    await answer(admin({ action: 'pin', id, pinned: true }));
    const shelf = async (person: Person | null) => (await answer(collection({ action: 'curated' }, person))).collections
      .find((row: { id: string }) => row.id === id).entries[0];
    expect((await shelf(omar)).starred).toBe(true);
    expect(await shelf(null)).not.toHaveProperty('starred');
    await answer(admin({ action: 'delete', id }));
  });

  it('names the person to someone outside until Show my name is off, by the maker page name when there is one', async () => {
    // Opening a page signs an address for its file: settings that name a store are enough, nothing is fetched
    Object.assign(process.env, { ARTIFACTS_S3_BUCKET: 'test', ARTIFACTS_S3_ENDPOINT: 'https://store.example.test',
      ARTIFACTS_S3_ACCESS_KEY_ID: 'test', ARTIFACTS_S3_SECRET_ACCESS_KEY: 'test', ARTIFACTS_PUBLIC_URL: 'https://pages.example.test' });
    const author = await makePerson('Nadia Account');
    const artifactId = await page(author);
    const nobody = { person: { signedIn: false as const }, inChat: false };
    const stranger = { person: { signedIn: true as const, identifier: omar.uuid }, inChat: false };
    const outside = async () => [(await openArtifact(artifactId, nobody)).artifact, (await openArtifact(artifactId, stranger)).artifact,
      await openByLink(artifactId)];
    const switchName = (value: boolean) => nameSwitch(author.id, value);
    await switchName(false);
    for (const seen of await outside()) {
      expect(seen.makerName).toBe('Brick');
      expect(JSON.stringify(seen)).not.toContain('Nadia Account');
    }
    expect((await openArtifact(artifactId, nobody)).artifact.owner).toEqual({ name: null });
    await switchName(true);
    expect((await openArtifact(artifactId, nobody)).artifact).toMatchObject({ makerName: 'Brick', owner: { name: 'Nadia Account' } });
    expect((await openByLink(artifactId)).byName).toBe('Nadia Account');
    // The owner still reads their own names
    const own = (await openArtifact(artifactId, { person: { signedIn: true, identifier: author.uuid }, inChat: false })).artifact;
    expect(own).toMatchObject({ makerName: 'Brick', owner: { name: 'Nadia Account' } });
    // So do the people in the chat the page was made in
    await prisma.artifact.update({ where: { id: artifactId }, data: { chatKind: 'dm', chatRef: 'ourChat' } });
    const inChat = (await openArtifact(artifactId, { person: { signedIn: true, identifier: omar.uuid }, inChat: true, chat: { kind: 'dm', ref: 'ourChat' } })).artifact;
    expect(inChat).toMatchObject({ makerName: 'Brick', owner: { name: 'Nadia Account' } });

    await choosePin(author, artifactId);
    expect(await profilePins(author.id)).toMatchObject([{ artifactId, makerName: 'Brick' }]);

    await answer(saveProfile(author, { name: 'N. Builds' }));
    expect((await openArtifact(artifactId, nobody)).artifact.owner).toEqual({ name: 'N. Builds' });
    expect((await openByLink(artifactId)).byName).toBe('N. Builds');
  });

  it('allows only the super admin to curate several makers, with the same gate, replacement and unpin rules', async () => {
    const user = { ...sara, isSuperAdmin: true, tags: [] };
    jest.mocked(getSessionUser).mockResolvedValue({ ...user, email: omar.email });
    await answer(admin({ action: 'mine' }), 403);
    jest.mocked(getSessionUser).mockResolvedValue(user);
    const { id } = (await answer(admin({ action: 'create', title: 'Friday Arcade' }))).collection;
    const a = await page(omar), b = await page(sara);
    await answer(admin({ action: 'add', id, ...ref(await page(sara, false)) }), 409);
    expect((await answer(admin({ action: 'candidates' }))).items.some((e: { subjectId: string }) => e.subjectId === a)).toBe(true);
    await answer(admin({ action: 'add', id, ...ref(a) }));
    await answer(admin({ action: 'add', id, ...ref(b) }));
    await answer(collection({ action: 'delete', id }), 404);
    await answer(admin({ action: 'pin', id, pinned: true }));
    const curated = async () => (await answer(collection({ action: 'curated' }, null))).collections.find((c: { id: string }) => c.id === id);
    expect(await curated()).toBeUndefined();
    expect(await pass(id, await revision(id))).toBe(true);
    expect((await curated()).entries).toHaveLength(2);
    await publish(a, 2);
    expect((await curated()).entries).toHaveLength(1);
    await answer(admin({ action: 'pin', id, pinned: false }));
    expect(await curated()).toBeUndefined();
  });

  it('keeps a curated shelf for Universe: a ban on, or the deletion of, the admin who made it neither hides nor removes it, and another admin keeps it', async () => {
    const first = await makePerson('Curator1'), second = await makePerson('Curator2'), member = await makePerson('Member1');
    const admins = process.env.SUPER_ADMINS;
    process.env.SUPER_ADMINS = [admins, first.email, second.email].join(',');
    const as = (person: Person) => jest.mocked(getSessionUser).mockResolvedValue({ ...person, isSuperAdmin: true, tags: [] } as never);
    as(first);
    const a = await page(omar);
    const { id } = (await answer(admin({ action: 'create', title: 'Universe picks' }))).collection;
    await answer(admin({ action: 'add', id, ...ref(a) }));
    await answer(admin({ action: 'pin', id, pinned: true }));
    expect(await pass(id, await revision(id))).toBe(true);
    // The owner column only records who made it
    expect(await prisma.discoverCollection.findUniqueOrThrow({ where: { id } })).toMatchObject({ ownerId: first.id, curated: true });
    const curated = async () => (await answer(collection({ action: 'curated' }, null))).collections.find((c: { id: string }) => c.id === id);
    expect((await curated()).entries).toHaveLength(1);
    // A ban on the account that made it does not hide the shelf.
    const ban = await prisma.ban.create({ data: { userId: first.id, worldId: null, universeId: null, isActive: true, reason: 'test' } });
    try {
      expect((await curated()).entries).toHaveLength(1);
    } finally {
      await prisma.ban.delete({ where: { id: ban.id } });
    }
    // Another admin maintains it, and it survives the creator's account being deleted, while a member's own collection goes with the member.
    as(second);
    await answer(admin({ action: 'rename', id, title: 'Universe picks, kept' }));
    expect(await pass(id, await revision(id))).toBe(true);
    const mineId = await createFor(member);
    await prisma.user.delete({ where: { id: first.id } });
    people.splice(people.indexOf(first.id), 1);
    expect(await prisma.discoverCollection.findUnique({ where: { id } })).toMatchObject({ title: 'Universe picks, kept', ownerId: first.id });
    expect((await curated()).entries).toHaveLength(1);
    await prisma.user.delete({ where: { id: member.id } });
    people.splice(people.indexOf(member.id), 1);
    expect(await prisma.discoverCollection.findUnique({ where: { id: mineId } })).toBeNull();
    await answer(admin({ action: 'delete', id }));
    process.env.SUPER_ADMINS = admins;
  });

  it('migration 254 replaces the trigger function only: a deleted account keeps its curated shelf, loses its own collections, and a second run changes nothing', async () => {
    const sql = readFileSync('prisma/migrations/20261217121000_discover_collections_keep_curated/migration.sql', 'utf8').replace(/--[^\n]*/g, '');
    const author = await makePerson('Gone'), shelf = randomUUID(), mineId = randomUUID();
    const rollback = new Error('rollback');
    await expect(prisma.$transaction(async tx => {
      // The function migration 253 made: it deleted every collection of the account, curated ones too.
      await tx.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION "remove_discover_galleries"() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN DELETE FROM "discover_makers" WHERE "user_id" = OLD."id"; DELETE FROM "discover_collections" WHERE "owner_id" = OLD."id"; RETURN OLD; END; $$`);
      for (let run = 0; run < 2; run++) {
        await tx.$executeRawUnsafe(sql);
        await tx.$executeRaw`INSERT INTO discover_collections (id, owner_id, title, curated) VALUES (${shelf}, ${author.id}, 'Shelf', true), (${mineId}, ${author.id}, 'Mine', false)`;
        await tx.$executeRaw`DELETE FROM users WHERE id = ${author.id}`;
        expect(await tx.$queryRaw<{ id: string }[]>`SELECT id FROM discover_collections WHERE id IN (${shelf}, ${mineId})`).toEqual([{ id: shelf }]);
        await tx.$executeRaw`DELETE FROM discover_collections WHERE id = ${shelf}`;
        await tx.$executeRaw`INSERT INTO users (id, uuid, name, email, updated_at) VALUES (${author.id}, ${author.uuid}, ${author.name}, ${author.email}, NOW())`;
      }
      throw rollback;
    })).rejects.toBe(rollback);
  });

  it('keeps the owner\u2019s saved listing through a withdrawal: publishing again asks for an explicit choice when it moved, and takes the first listing when there was none', async () => {
    const author = await makePerson('Withdrawer');
    const a = await page(author);
    const id = await createFor(author);
    await answer(collection({ action: 'add', id, ...ref(a) }, author));
    await answer(collection({ action: 'publish', id }, author));
    expect(await pass(id, await revision(id))).toBe(true);
    const saved = await prisma.discoverCollectionEntry.findUniqueOrThrow({ where: { collectionId_kind_subjectId: { collectionId: id, ...ref(a) } } });
    expect(saved.listingId).not.toBeNull();
    await answer(collection({ action: 'private', id }, author)); // withdraw
    await publish(a, 2); // the page moves on and is listed again, as a new listing
    await list({ kind: 'artifact', id: a }, author);
    await answer(collection({ action: 'publish', id }, author), 409);
    const kept = await prisma.discoverCollectionEntry.findUniqueOrThrow({ where: { collectionId_kind_subjectId: { collectionId: id, ...ref(a) } } });
    expect(kept).toMatchObject({ listingId: saved.listingId, epoch: saved.epoch, version: saved.version });
    expect(await prisma.discoverCollection.findUniqueOrThrow({ where: { id } })).toMatchObject({ state: 'private' });
    // An explicit choice of the listing that is there now, then publishing works.
    await answer(collection({ action: 'replace', id, ...ref(a), version: 2 }, author));
    expect((await answer(collection({ action: 'publish', id }, author))).collection.state).toBe('checking');
    expect((await prisma.discoverCollectionEntry.findUniqueOrThrow({ where: { collectionId_kind_subjectId: { collectionId: id, ...ref(a) } } })).version).toBe(2);
    // A save made before the item had any listing takes the first listing that is there, when it is the version that was saved (the latest, 2).
    const early = await page(author, false);
    const other = await createFor(author);
    await answer(collection({ action: 'add', id: other, ...ref(early) }, author));
    expect((await prisma.discoverCollectionEntry.findFirstOrThrow({ where: { collectionId: other } })).listingId).toBeNull();
    await prisma.artifact.update({ where: { id: early }, data: { openScope: 'link', publishedVersion: 2, publishedTitle: 'Now public' } });
    await list({ kind: 'artifact', id: early }, author);
    expect((await answer(collection({ action: 'publish', id: other }, author))).collection.state).toBe('checking');
    expect((await prisma.discoverCollectionEntry.findFirstOrThrow({ where: { collectionId: other } })).listingId).not.toBeNull();
  });

  it('shows the owner the version they saved, and says when they can open a newer one', async () => {
    const author = await makePerson('Rana');
    const id = await createFor(author), pageId = await page(author);
    const read = async () => (await answer(collection({ id, action: 'get' }, author))).collection.entries[0];
    // Version 1 is listed and the owner can open their draft version 2; they save the listed one.
    const added = (await answer(collection({ action: 'add', id, ...ref(pageId), version: 1 }, author))).collection.entries[0];
    for (const shown of [added, await read()]) {
      expect(shown).toMatchObject({ version: 1, title: 'Pixel Quiz', newerVersion: 2 });
      expect(shown.savedVersion).toBeUndefined();
    }
    expect((await prisma.discoverCollectionEntry.findFirstOrThrow({ where: { collectionId: id } })).listingId).not.toBeNull();
    // A draft the owner saved is shown as it is (no extra field) until they open another version.
    const other = await createFor(author);
    await answer(collection({ action: 'add', id: other, ...ref(pageId), version: 2 }, author));
    const draft = (await answer(collection({ id: other, action: 'get' }, author))).collection.entries[0];
    expect(draft).toMatchObject({ version: 2, title: 'Draft title' });
    expect(draft.newerVersion).toBeUndefined();
    expect(draft.savedVersion).toBeUndefined();
    await prisma.artifact.update({ where: { id: pageId }, data: { latestVersion: 3, versions: { create: { number: 3, fileKey: randomUUID(), sizeBytes: 10 } } } });
    const moved = (await answer(collection({ id: other, action: 'get' }, author))).collection.entries[0];
    expect(moved).toMatchObject({ version: 3, savedVersion: 2 });
  });

  it('shows the saved version when its first listing appears after the save, with the newer draft said next to it', async () => {
    const author = await makePerson('Samar');
    const id = await createFor(author), pageId = await page(author, false);
    // Unlisted version 2 is saved (a draft, no listing) ...
    await answer(collection({ action: 'add', id, ...ref(pageId), version: 2 }, author));
    expect((await prisma.discoverCollectionEntry.findFirstOrThrow({ where: { collectionId: id } })).listingId).toBeNull();
    // ... then version 2 is listed ... and then the owner starts a draft version 3.
    await prisma.artifact.update({ where: { id: pageId }, data: { openScope: 'link', publishedVersion: 2, publishedTitle: 'Listed two' } });
    await list({ kind: 'artifact', id: pageId }, author);
    await prisma.artifact.update({ where: { id: pageId }, data: { latestVersion: 3, versions: { create: { number: 3, fileKey: randomUUID(), sizeBytes: 10 } } } });
    const shown = (await answer(collection({ id, action: 'get' }, author))).collection.entries[0];
    expect(shown).toMatchObject({ version: 2, title: 'Listed two', newerVersion: 3 });
    expect(shown.savedVersion).toBeUndefined();
    // Make public sends exactly that version
    expect((await answer(collection({ action: 'publish', id }, author))).collection.entries[0]).toMatchObject({ version: 2 });
    expect(await prisma.discoverCollectionEntry.findFirstOrThrow({ where: { collectionId: id } })).toMatchObject({ version: 2 });
  });

  it('opens a page by link at the version a card names or not at all, and never another version', async () => {
    const files = { urlFor: (fileKey: string) => 'https://bucket.test/' + fileKey, get: async () => '' } as never;
    const pageId = await page(sara);
    const at = (version: number | null) => openByLink(pageId, { files, now: new Date() }, version);
    expect((await at(null)).version).toBe(1);
    expect((await at(1)).version).toBe(1);
    // Version 2 exists as a draft, but the link shows version 1: asking for 2 is not a way to see it
    await expect(at(2)).rejects.toMatchObject({ code: 'not_found' });
    await publish(pageId, 2);
    await expect(at(1)).rejects.toMatchObject({ code: 'not_found' });
    expect((await at(2)).version).toBe(2);
    await expect(at(3)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('keeps the draft version the owner saved: publishing never swaps it for the listed version, and an explicit choice works', async () => {
    const author = await makePerson('Dana');
    const id = await createFor(author), pageId = await page(author);
    // Version 1 is listed; the owner saves their draft version 2, which has no listing.
    await answer(collection({ action: 'add', id, ...ref(pageId), version: 2 }, author));
    const saved = () => prisma.discoverCollectionEntry.findFirstOrThrow({ where: { collectionId: id } });
    expect(await saved()).toMatchObject({ version: 2, listingId: null });
    await answer(collection({ action: 'publish', id }, author), 409);
    expect(await saved()).toMatchObject({ version: 2, listingId: null });
    expect((await prisma.discoverCollection.findUniqueOrThrow({ where: { id } })).state).toBe('private');
    // Choosing the listed version is an explicit step, and then publishing works.
    await answer(collection({ action: 'remove', id, ...ref(pageId) }, author));
    await answer(collection({ action: 'add', id, ...ref(pageId), version: 1 }, author));
    expect((await answer(collection({ action: 'publish', id }, author))).collection.state).toBe('checking');
    expect(await saved()).toMatchObject({ version: 1 });
    expect((await saved()).listingId).not.toBeNull();
  });

  /**
   * Runs `work` in a transaction that stays open, starts `request`, and reports whether the request's own database session was waiting
   * for that transaction (pg_blocking_pids names the writer's backend) before the transaction was allowed to end.
   */
  async function waitsFor(work: (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => Promise<void>, request: () => Promise<Response>) {
    let release!: () => void, started!: () => void, pid = 0;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { started = resolve; });
    const writer = prisma.$transaction(async tx => {
      pid = Number((await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0].pid);
      await work(tx);
      started();
      await hold;
    }, { timeout: 30000 });
    await ready;
    let settled = false, waited = false;
    const pending = request().finally(() => { settled = true; });
    try {
      for (let i = 0; i < 200 && !settled && !waited; i++) {
        const blocked = await prisma.$queryRaw<unknown[]>`
          SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND ${pid} = ANY(pg_blocking_pids(pid))`;
        waited = blocked.length > 0;
        if (!waited) await new Promise(resolve => setTimeout(resolve, 25));
      }
    } finally {
      release();
      await writer;
    }
    return { waited, response: await pending };
  }

  async function replacement() {
    const id = await create(), first = await page(sara), second = await page(sara);
    await add(id, first);
    await add(id, second);
    await answer(collection({ action: 'publish', id }));
    expect(await pass(id, await revision(id))).toBe(true);
    await publish(first, 2);
    await list({ kind: 'artifact', id: first }, sara);
    const shown = (await mine(id)).entries.find((e: { subjectId: string }) => e.subjectId === first);
    expect(shown).toMatchObject({ reviewReplacement: true, version: 2 });
    return { id, first, replace: () => collection({ action: 'replace', id, ...ref(first), version: 2, listingId: shown.listingId, epoch: shown.epoch }) };
  }

  it('waits for the publication row of the item it replaces, even when nobody holds the item\u2019s own lock', async () => {
    const { first, replace } = await replacement();
    // Only the publication row is held (the row an older Orbit changes to end or restore a publication).
    const { waited, response } = await waitsFor(async tx => {
      await tx.artifact.update({ where: { id: first }, data: { publishedTitle: 'Held row' } });
    }, replace);
    expect(waited).toBe(true);
    await response.json();
  });

  it('waits for the item\u2019s own lock, even when nobody holds its publication row', async () => {
    const { first, replace } = await replacement();
    // Only the item's lock is held (a listing step is in progress).
    const { waited, response } = await waitsFor(async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${'discover:artifact:' + first})) IS NULL AS held`;
    }, replace);
    expect(waited).toBe(true);
    expect(response.status).toBe(200);
  });

  it('holds the publication and the listing still between validating a replacement and writing it', async () => {
    const { id, first, replace } = await replacement();
    // The page is published at version 1 again in a transaction that has not committed yet; the replacement reviewed at version 2 meets it.
    const { waited, response } = await waitsFor(async tx => {
      await tx.artifact.update({ where: { id: first }, data: { publishedVersion: 1, publishedTitle: 'Game 1' } });
      await reconcileDiscover(tx, { kind: 'artifact', id: first }, { now: new Date() });
    }, replace);
    expect(waited).toBe(true);
    // The page moved on between her review and "Use this version": the reason says so, not the public-collection rule
    expect(await answer(Promise.resolve(response), 409)).toMatchObject({ error: 'changed' });
    expect((await prisma.discoverCollectionEntry.findUniqueOrThrow({ where: { collectionId_kind_subjectId: { collectionId: id, ...ref(first) } } })).version).toBe(1);
  });

  const deadlocks = async () => Number((await prisma.$queryRaw<{ n: bigint }[]>`SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()`)[0].n);
  /** Waits until another session is blocked by the one with this backend id (false when nobody was within five seconds). */
  async function blockedBy(pid: number) {
    for (let i = 0; i < 200; i++) {
      const rows = await prisma.$queryRaw<unknown[]>`
        SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND ${pid} = ANY(pg_blocking_pids(pid))`;
      if (rows.length) return true;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return false;
  }
  /** A private collection with a page and a copy of it that an older Orbit saved (it names its source and has no list of ancestors). */
  async function legacyCopy() {
    const id = await create(), original = await page(sara), copy = await page(sara);
    await prisma.artifact.update({ where: { id: copy }, data: { copiedFromId: original, copyAncestors: [] } });
    await add(id, copy);
    await add(id, original);
    return { id, original, copy };
  }
  // The database ends the transaction that waited LONGEST for its deadlock (the one whose deadlock_timeout runs out first). Each test lets the
  // side it is about wait a good while before the other side asks for its second lock, so that side is the one that is ended.
  const later400 = () => new Promise(resolve => setTimeout(resolve, 400));

  it('makes the edit again when it is the one the database ends in a deadlock with a legacy copy\u2019s deletion', async () => {
    const { id, original, copy } = await legacyCopy();
    const before = await deadlocks();
    // What retireDiscoverOf does for a page being deleted: the original's lock first, then the pages that name it as their source.
    let locked!: () => void;
    const taken = new Promise<void>(resolve => { locked = resolve; });
    const deleting = prisma.$transaction(async tx => {
      const pid = Number((await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0].pid);
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${'discover:artifact:' + original})) IS NULL AS held`;
      locked();
      // The publication holds the copy's row and waits for the original's lock; only then is the copy's row asked for.
      expect(await blockedBy(pid)).toBe(true);
      await later400();
      await tx.artifact.updateMany({ where: { id: copy }, data: { copyAncestors: [original] } });
    }, { timeout: 30000 });
    // A rejection of the deletion is looked at below, never left unhandled (and never waited for in vain).
    const deletion = deleting.then(() => null, (error: unknown) => error);
    await taken;
    const publishing = collection({ action: 'publish', id });
    const ended = await deletion;
    const result = await answer(publishing);
    expect(ended).toBeNull();
    expect(result.collection.state).toBe('checking');
    expect(await deadlocks()).toBe(before + 1);
  });

  it('makes the deletion of a page again when it is the one the database ends in a deadlock with a collection that selects the page and its legacy copy', async () => {
    const { original, copy } = await legacyCopy();
    const before = await deadlocks();
    // What a publication does: the copy's row first, then the original's.
    let locked!: () => void, proceed!: () => void;
    const taken = new Promise<void>(resolve => { locked = resolve; });
    const go = new Promise<void>(resolve => { proceed = resolve; });
    let pid = 0;
    const holding = prisma.$transaction(async tx => {
      pid = Number((await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0].pid);
      await tx.$queryRaw`SELECT 1 AS one FROM artifacts WHERE id = ${copy} FOR SHARE`;
      locked();
      await go;
      await tx.$queryRaw`SELECT 1 AS one FROM artifacts WHERE id = ${original} FOR SHARE`;
    }, { timeout: 30000 });
    const holder = holding.then(() => null, (error: unknown) => error);
    await taken;
    const viewer = { person: { signedIn: true as const, identifier: sara.uuid, name: sara.uuid }, inChat: false };
    const deleting = deleteArtifact(original, viewer, { files: { remove: async () => undefined } as never, now: new Date() });
    const deletion = deleting.then(value => value, (error: unknown) => error);
    // The deletion has the original's row and waits for the copy's row (held by the publication); only then does the publication ask for the original's.
    expect(await blockedBy(pid)).toBe(true);
    await later400();
    proceed();
    expect(await holder).toBeNull();
    expect(await deletion).toEqual({ deleted: true });
    expect(await prisma.artifact.findUnique({ where: { id: original } })).toBeNull();
    expect(await deadlocks()).toBe(before + 1);
  });

  it('reserves a handle an account gave up for that account: a rename or a deletion cannot hand a shared address to someone else', async () => {
    const owner = await makePerson('Reserve1'), other = await makePerson('Reserve2');
    const save = (name: string, person: Person) => maker({ action: 'save', enabled: true, handle: name + '-' + tag }, person);
    await answer(save('old', owner));
    await answer(save('new', owner));
    // The old address shows nobody, and another account cannot claim it (a different account's own handle is still refused as before)
    await answer(maker({ action: 'get', handle: 'old-' + tag }, null), 404);
    await answer(save('old', other), 409);
    await answer(save('new', other), 409);
    expect(await prisma.discoverHandleReservation.findUnique({ where: { handle: 'old-' + tag } })).toMatchObject({ userId: owner.id });
    // The account that gave it up takes it back, and then it is the other handle that is kept
    await answer(save('old', owner));
    expect(await prisma.discoverHandleReservation.findUnique({ where: { handle: 'old-' + tag } })).toBeNull();
    expect(await prisma.discoverHandleReservation.findUnique({ where: { handle: 'new-' + tag } })).toMatchObject({ userId: owner.id });
    await answer(maker({ action: 'get', handle: 'old-' + tag }, owner));
    // A deleted account's handle stays reserved for it, so nobody else can take the address
    await prisma.user.delete({ where: { id: owner.id } });
    people.splice(people.indexOf(owner.id), 1);
    expect(await prisma.discoverMaker.findUnique({ where: { userId: owner.id } })).toBeNull();
    expect(await prisma.discoverHandleReservation.findUnique({ where: { handle: 'old-' + tag } })).toMatchObject({ userId: owner.id });
    await answer(save('old', other), 409);
    await answer(maker({ action: 'get', handle: 'old-' + tag }, null), 404);
    await answer(save('free', other));
  });

  it('keeps only the latest few handles an account gave up, so renaming over and over cannot hold unlimited names', async () => {
    const owner = await makePerson('Reserve3'), other = await makePerson('Reserve4');
    const save = (name: string, person: Person) => maker({ action: 'save', enabled: true, handle: name + '-' + tag }, person);
    const names = Array.from({ length: MAX_RESERVED_HANDLES + 2 }, (_, i) => 'cap' + i);
    for (const name of names) await answer(save(name, owner));
    // The last one is in use; of the others the latest MAX_RESERVED_HANDLES are kept, so the oldest is free again
    const kept = (await prisma.discoverHandleReservation.findMany({ where: { userId: owner.id } })).map(r => r.handle).sort();
    expect(kept).toEqual(names.slice(1, -1).map(name => name + '-' + tag).sort());
    await answer(save(names[1], other), 409);
    await answer(save(names[0], other));
    // Deleting the account reserves its active handle too, and the same limit applies: the oldest one that was kept is free again
    await prisma.user.delete({ where: { id: owner.id } });
    people.splice(people.indexOf(owner.id), 1);
    const afterDeletion = (await prisma.discoverHandleReservation.findMany({ where: { userId: owner.id } })).map(r => r.handle).sort();
    expect(afterDeletion).toEqual(names.slice(2).map(name => name + '-' + tag).sort());
    await answer(save(names[2], other), 409);
    await answer(save(names[1], other));
  });

  it('puts the handle given up last as the newest, even when an earlier save was stamped later by the clock', async () => {
    const owner = await makePerson('Reserve5');
    const save = (name: string) => maker({ action: 'save', enabled: true, handle: name + '-' + tag }, owner);
    // Kept handles that look newer than the clock (as the effect of a save that began earlier and finished later would be)
    const far = new Date(Date.now() + 86_400_000);
    await answer(save('ord0'));
    await answer(save('ord1'));
    await prisma.discoverHandleReservation.update({ where: { handle: 'ord0-' + tag }, data: { retiredAt: far } });
    await answer(save('ord2'));
    const rows = await prisma.discoverHandleReservation.findMany({ where: { userId: owner.id }, orderBy: { retiredAt: 'asc' } });
    expect(rows.map(r => r.handle)).toEqual(['ord0-' + tag, 'ord1-' + tag]);
    expect(rows[1].retiredAt.getTime()).toBeGreaterThan(rows[0].retiredAt.getTime());
    // With the limit reached, the handle given up now is the newest, and the oldest by that order (ord0, which looked newest by the clock) is the one released
    for (const name of ['ord3', 'ord4', 'ord5', 'ord6']) await answer(save(name));
    const kept = (await prisma.discoverHandleReservation.findMany({ where: { userId: owner.id } })).map(r => r.handle).sort();
    expect(kept).toEqual(['ord1', 'ord2', 'ord3', 'ord4', 'ord5'].map(name => name + '-' + tag));
    // The same when the account is deleted: its active handle (ord6) is stamped as the newest, and the oldest by that order is released
    await prisma.user.delete({ where: { id: owner.id } });
    people.splice(people.indexOf(owner.id), 1);
    const rest = await prisma.discoverHandleReservation.findMany({ where: { userId: owner.id }, orderBy: { retiredAt: 'asc' } });
    expect(rest.map(r => r.handle)).toEqual(['ord2', 'ord3', 'ord4', 'ord5', 'ord6'].map(name => name + '-' + tag));
  });

  it('migration 255 writes the reservation of a deleted account\u2019s handle and keeps the rest of the trigger function as it was', async () => {
    const earlier = readFileSync('prisma/migrations/20261217121000_discover_collections_keep_curated/migration.sql', 'utf8').replace(/--[^\n]*/g, '');
    const full = readFileSync('prisma/migrations/20261217122000_discover_handle_reservations/migration.sql', 'utf8').replace(/--[^\n]*/g, '');
    const replacing = full.slice(full.indexOf('CREATE OR REPLACE FUNCTION'));
    const author = await makePerson('Gone2'), shelf = randomUUID(), mineId = randomUUID(), name = 'gone-' + tag;
    const rollback = new Error('rollback');
    await expect(prisma.$transaction(async tx => {
      await tx.$executeRawUnsafe(earlier);
      for (let run = 0; run < 2; run++) {
        await tx.$executeRawUnsafe(replacing);
        await tx.$executeRaw`INSERT INTO discover_makers (user_id, handle, name, enabled) VALUES (${author.id}, ${name}, 'Gone', true)`;
        await tx.$executeRaw`INSERT INTO discover_collections (id, owner_id, title, curated) VALUES (${shelf}, ${author.id}, 'Shelf', true), (${mineId}, ${author.id}, 'Mine', false)`;
        // A handle this account kept earlier that looks newer than the clock: the one given up by the deletion is still stamped after it
        await tx.$executeRaw`INSERT INTO discover_handle_reservations (handle, user_id, retired_at) VALUES (${'seed' + run + '-' + tag}, ${author.id}, NOW() + interval '1 day')`;
        await tx.$executeRaw`DELETE FROM users WHERE id = ${author.id}`;
        // The handle is reserved for the account, the maker row and the account's own collection are gone, the curated shelf stays
        expect(await tx.$queryRaw`SELECT handle, user_id FROM discover_handle_reservations WHERE handle = ${name}`).toEqual([{ handle: name, user_id: author.id }]);
        expect(await tx.$queryRaw`SELECT (SELECT retired_at FROM discover_handle_reservations WHERE handle = ${name}) > (SELECT retired_at FROM discover_handle_reservations WHERE handle = ${'seed' + run + '-' + tag}) AS later`).toEqual([{ later: true }]);
        await tx.$executeRaw`DELETE FROM discover_handle_reservations WHERE user_id = ${author.id}`;
        expect(await tx.$queryRaw`SELECT 1 FROM discover_makers WHERE user_id = ${author.id}`).toEqual([]);
        expect((await tx.$queryRaw<{ id: string }[]>`SELECT id FROM discover_collections WHERE id IN (${shelf}, ${mineId})`).map(r => r.id)).toEqual([shelf]);
        await tx.$executeRaw`DELETE FROM discover_collections WHERE id = ${shelf}`;
        await tx.$executeRaw`INSERT INTO users (id, uuid, name, email, updated_at) VALUES (${author.id}, ${author.uuid}, ${author.name}, ${author.email}, NOW())`;
      }
      throw rollback;
    })).rejects.toBe(rollback);
  });

  it('migration 255 stamps a deleted account\u2019s own already-reserved handle as given up now, so it is not the one released', async () => {
    const full = readFileSync('prisma/migrations/20261217122000_discover_handle_reservations/migration.sql', 'utf8').replace(/--[^\n]*/g, '');
    const author = await makePerson('Back'), other = await makePerson('Holder'), live = 'back-' + tag, held = 'held-' + tag;
    const rollback = new Error('rollback');
    await expect(prisma.$transaction(async tx => {
      await tx.$executeRawUnsafe(full.slice(full.indexOf('CREATE OR REPLACE FUNCTION')));
      await tx.$executeRaw`INSERT INTO discover_makers (user_id, handle, name, enabled) VALUES (${author.id}, ${live}, 'Back', true)`;
      // An Orbit that predates the reservations let the account take its handle back and left the old reservation, older than five newer ones
      await tx.$executeRaw`INSERT INTO discover_handle_reservations (handle, user_id, retired_at) VALUES (${live}, ${author.id}, NOW() - interval '10 days')`;
      for (let n = 1; n <= MAX_RESERVED_HANDLES; n++) await tx.$executeRaw`INSERT INTO discover_handle_reservations (handle, user_id, retired_at) VALUES (${'newer' + n + '-' + tag}, ${author.id}, NOW() - interval '1 day' * ${n}::int)`;
      await tx.$executeRaw`DELETE FROM users WHERE id = ${author.id}`;
      const kept = (await tx.$queryRaw<{ handle: string }[]>`SELECT handle FROM discover_handle_reservations WHERE user_id = ${author.id}`).map(r => r.handle);
      expect(kept).toContain(live);
      expect(kept).toHaveLength(MAX_RESERVED_HANDLES);
      // Another account's reservation of a handle is never restamped or taken over
      await tx.$executeRaw`INSERT INTO discover_handle_reservations (handle, user_id, retired_at) VALUES (${held}, ${author.id}, NOW() - interval '10 days')`;
      await tx.$executeRaw`INSERT INTO discover_makers (user_id, handle, name, enabled) VALUES (${other.id}, ${held}, 'Holder', true)`;
      await tx.$executeRaw`DELETE FROM users WHERE id = ${other.id}`;
      expect(await tx.$queryRaw`SELECT user_id, retired_at < NOW() - interval '9 days' AS old FROM discover_handle_reservations WHERE handle = ${held}`).toEqual([{ user_id: author.id, old: true }]);
      throw rollback;
    })).rejects.toBe(rollback);
  });

  it('refuses a person who cannot open the page before anyone is made to wait for the page\u2019s locks', async () => {
    const hidden = await page(omar, false), id = await create();
    // The page's owner is writing to it and has its listing step open: both locks are held
    const { waited, response } = await waitsFor(async tx => {
      await tx.artifact.update({ where: { id: hidden }, data: { publishedTitle: 'Held row' } });
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${'discover:artifact:' + hidden})) IS NULL AS held`;
    }, () => collection({ action: 'add', id, ...ref(hidden) }));
    expect(response.status).toBe(404);
    expect(waited).toBe(false);
  });

  it('refuses publishing a saved page that can no longer be published before anyone is made to wait for the page\u2019s locks, and still waits for a page that can', async () => {
    const gone = await page(sara), kept = await page(sara), id = await create();
    await add(id, gone);
    await add(id, kept);
    // The first page is withdrawn from the link, so it can no longer be published
    await prisma.artifact.update({ where: { id: gone }, data: { openScope: 'me' } });
    const holding = (target: string) => async (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => {
      // The page's owner has the page's row (as an update or a delete would) and its listing step open; nothing about the page changes
      await tx.$queryRaw`SELECT 1 AS one FROM artifacts WHERE id = ${target} FOR NO KEY UPDATE`;
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${'discover:artifact:' + target})) IS NULL AS held`;
    };
    const refused = await waitsFor(holding(kept), () => collection({ action: 'publish', id }));
    expect(refused.response.status).toBeGreaterThanOrEqual(400);
    expect(refused.waited).toBe(false);
    // A collection whose saved pages can all be published does wait for the locks of the page its owner is writing to
    const second = await create('Second');
    await add(second, kept);
    const published = await waitsFor(holding(kept), () => collection({ action: 'publish', id: second }));
    expect(published.waited).toBe(true);
    expect(published.response.status).toBe(200);
  });

  it('refuses a person who may not edit a collection before its owner is made to wait for the write lock', async () => {
    const id = await create();
    const holding = async (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => {
      await tx.$queryRaw`SELECT id FROM discover_collections WHERE id = ${id} FOR UPDATE`;
    };
    for (const action of [{ action: 'rename', id, title: 'Mine now' }, { action: 'delete', id }]) {
      const stranger = await waitsFor(holding, () => collection(action, omar));
      expect(stranger.response.status).toBe(404);
      expect(stranger.waited).toBe(false);
    }
    // The owner's own edit does wait for it, and then succeeds
    const owner = await waitsFor(holding, () => collection({ action: 'rename', id, title: 'Renamed' }));
    expect(owner.waited).toBe(true);
    expect(owner.response.status).toBe(200);
    // A curated shelf is not a member's to edit either way
    jest.mocked(getSessionUser).mockResolvedValue({ ...sara, isSuperAdmin: true, tags: [] } as never);
    const shelf = (await answer(admin({ action: 'create', title: 'Universe picks' }))).collection.id as string;
    const lockedShelf = async (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => {
      await tx.$queryRaw`SELECT id FROM discover_collections WHERE id = ${shelf} FOR UPDATE`;
    };
    const member = await waitsFor(lockedShelf, () => collection({ action: 'rename', id: shelf, title: 'Mine' }));
    expect(member.response.status).toBe(404);
    expect(member.waited).toBe(false);
    await answer(admin({ action: 'delete', id: shelf }));
  });

  it('lets an account that holds a reserved handle keep it, and leaves the reservation to the account it belongs to', async () => {
    const first = await makePerson('Reserve6'), holder = await makePerson('Reserve7');
    const save = (name: string, person: Person) => maker({ action: 'save', enabled: true, handle: name + '-' + tag }, person);
    await answer(save('shared', first));
    await answer(save('moved', first));
    expect(await prisma.discoverHandleReservation.findUnique({ where: { handle: 'shared-' + tag } })).toMatchObject({ userId: first.id });
    // An Orbit from before reservations let another account claim it: the row is written with no check, the reservation is still there
    await prisma.discoverMaker.create({ data: { userId: holder.id, handle: 'shared-' + tag, name: 'Holder', enabled: true } });
    // The account that holds it can still edit its page, and cannot be refused its own address
    expect((await answer(save('shared', holder))).profile).toMatchObject({ handle: 'shared-' + tag, name: 'Holder' });
    // The account it was kept for cannot take a handle another account serves
    await answer(save('shared', first), 409);
    // When the holder gives it up, the reservation stays the first account's (it does not pass to the holder), so the first account takes it back
    await answer(save('holder-new', holder));
    expect(await prisma.discoverHandleReservation.findUnique({ where: { handle: 'shared-' + tag } })).toMatchObject({ userId: first.id });
    await answer(save('shared', first));
    expect(await prisma.discoverHandleReservation.findUnique({ where: { handle: 'shared-' + tag } })).toBeNull();
    // The same when the holder's account is deleted while it holds a handle that is kept for another account
    const third = await makePerson('Reserve8'), fourth = await makePerson('Reserve9');
    await answer(save('lent', third));
    await answer(save('lent-moved', third));
    await prisma.discoverMaker.create({ data: { userId: fourth.id, handle: 'lent-' + tag, name: 'Holder', enabled: true } });
    await prisma.user.delete({ where: { id: fourth.id } });
    people.splice(people.indexOf(fourth.id), 1);
    expect(await prisma.discoverHandleReservation.findUnique({ where: { handle: 'lent-' + tag } })).toMatchObject({ userId: third.id });
    await answer(save('lent', third));
  });

  it('counts a handle from the moment it is given up again, also when an older Orbit let the account hold it again without removing its reservation', async () => {
    const owner = await makePerson('Reserve10'), other = await makePerson('Reserve11');
    const save = (name: string, person: Person = owner) => maker({ action: 'save', enabled: true, handle: name + '-' + tag }, person);
    for (let i = 0; i <= MAX_RESERVED_HANDLES; i++) await answer(save('own' + i));
    // An older Orbit changes the handle back to the first one without touching the reservation (which stays)
    await prisma.discoverMaker.update({ where: { userId: owner.id }, data: { handle: 'own0-' + tag } });
    expect(await prisma.discoverHandleReservation.findUnique({ where: { handle: 'own0-' + tag } })).toMatchObject({ userId: owner.id });
    await answer(save('own6'));
    await answer(save('own7'));
    // own0 was given up again after own1 to own4, so it is own1 that is released, not own0
    const kept = (await prisma.discoverHandleReservation.findMany({ where: { userId: owner.id } })).map(r => r.handle).sort();
    expect(kept).toEqual(['own0', 'own2', 'own3', 'own4', 'own6'].map(name => name + '-' + tag));
    await answer(save('own0', other), 409);
    await answer(save('own1', other));
  });

  it('does not make another maker\u2019s publication changes wait for a private save that stands for no listing', async () => {
    const id = await create();
    const open = await page(omar, false);
    await prisma.artifact.update({ where: { id: open }, data: { openScope: 'link', publishedVersion: 1, publishedTitle: 'Open, not on Discover' } });
    const holding = (target: string) => async (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => {
      await tx.$queryRaw`SELECT 1 AS one FROM artifacts WHERE id = ${target} FOR NO KEY UPDATE`;
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${'discover:artifact:' + target})) IS NULL AS held`;
    };
    const draft = await waitsFor(holding(open), () => collection({ action: 'add', id, ...ref(open) }));
    expect(draft.response.status).toBe(200);
    expect(draft.waited).toBe(false);
    expect((await prisma.discoverCollectionEntry.findFirstOrThrow({ where: { collectionId: id } })).listingId).toBeNull();
    // A save that stands for a listing still holds the listing still while it is written
    const listedPage = await page(omar), other = await create('Other');
    const listing = await waitsFor(holding(listedPage), () => collection({ action: 'add', id: other, ...ref(listedPage) }));
    expect(listing.waited).toBe(true);
    expect(listing.response.status).toBe(200);
  });

  it('serializes mixed-case claims of one handle', async () => {
    const one = await makePerson('Ali'), two = await makePerson('Huda');
    const save = { action: 'save', handle: 'Artist-' + tag };
    const results = await Promise.all([maker(save, one), maker({ ...save, handle: save.handle.toLowerCase() }, two)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    const [owner, other] = results[0].ok ? [one, two] : [two, one];
    await answer(maker(save, other), 409);
    expect((await answer(maker({ action: 'me' }, owner))).profile).toEqual({ handle: save.handle.toLowerCase(), name: owner.name, bio: '', enabled: true });
    expect((await answer(maker({ action: 'preview' }, owner))).maker.name).toBe(owner.name);
    await answer(maker({ ...save, handle: 'admin' }, owner), 400);
  });

  it('returns only visitor fields, one public pin and public template credits, with both noindex protections', async () => {
    const author = await makePerson('Lina');
    const brick = await createBrick({ ownerId: author.id, name: 'Private live Brick', description: 'Quiz', characterTextureId: 'brick-red', chatInstructions: 'Private text', hello: 'Hi' });
    bots.push(brick.id);
    const artifactId = await page(author, true, brick.id);
    const secret = await page(author, false);
    const id = await createFor(author);
    await answer(collection({ action: 'add', id, ...ref(artifactId) }, author));
    await answer(collection({ action: 'publish', id }, author));
    expect(await pass(id, await revision(id))).toBe(true);
    await createFor(author);
    await answer(saveProfile(author, { address: handleName, name: 'سارة', bio: '<img onerror=alert(1)>\nSecond line',
      links: [{ label: '<b>Site</b>', url: 'https://example.test/?a=1&b=2' }] }));
    const get = { action: 'get', handle: handleName };
    expect((await answer(maker(get, null))).maker.items[0].brickName).toBe('Brick');

    const tpl = await prisma.brickTemplate.create({ data: { makerId: author.id, botId: brick.id, versions: { create: {
      number: 1, name: 'Public recipe', contentHash: randomUUID(),
    } } } });
    subjects.push(tpl.id);
    await list({ kind: 'brick_template', id: tpl.id }, author);
    const pin = { artifactId, version: 1, title: 'Pixel Quiz', kind: 'app', why: 'An example' };
    await choosePin(author, artifactId);
    const { maker: visitor } = await answer(maker(get, null));
    // Name, line and links from the profile; nothing else of it, so no passport stamps (a passport can be for friends only)
    expect(Object.keys(visitor).sort()).toEqual(['bio', 'collections', 'handle', 'items', 'links', 'name', 'picture', 'pin']);
    expect(visitor).toMatchObject({ name: 'سارة', bio: '<img onerror=alert(1)>\nSecond line', links: [{ label: '<b>Site</b>', url: 'https://example.test/?a=1&b=2' }] });
    expect(visitor.picture.length).toBeGreaterThan(0);
    expect(visitor.pin).toEqual(pin);
    expect(visitor.items).toHaveLength(2);
    expect(visitor.items.map((e: { brickName: string }) => e.brickName).sort()).toEqual(['Brick', 'Public recipe']);
    expect(Object.keys(visitor.items[0]).sort()).toEqual(['artifactKind', 'brickName', 'epoch', 'kind', 'listingId', 'makerHandle', 'makerName', 'reviewReplacement', 'subjectId', 'title', 'unavailable', 'version']);
    expect(visitor.collections).toHaveLength(1);
    expect(Object.keys(visitor.collections[0]).sort()).toEqual(['curated', 'entries', 'id', 'intro', 'ownerName', 'state', 'title']);
    // A collection on the page goes by the same name
    expect(visitor.collections[0].ownerName).toBe('سارة');
    for (const field of [author.id, author.uuid, author.email, secret, 'Private', 'Draft title', brick.id]) {
      expect(JSON.stringify(visitor)).not.toContain(field);
    }
    expect((await answer(maker({ action: 'visit', userId: author.uuid }, null))).maker).toEqual(visitor);
    // The preview asked from the game also answers the Bricks a stranger would see: none here
    expect((await answer(maker({ action: 'preview' }, author))).maker).toEqual({ ...visitor, bricks: [] });
    const render = () => makerPage(new Request('https://orbit.example.test/', { headers: { 'Accept-Language': 'ar' } }), { params: Promise.resolve({ handle: handleName }) });
    const response = await render();
    expect(response.headers.get('X-Robots-Tag')).toBe('noindex');
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    const html = await response.text();
    expect(html).toContain('<meta name="robots" content="noindex">');
    expect(html).toContain('dir="rtl"');
    expect(html).toContain('&lt;img onerror=');
    expect(html).not.toContain('<img onerror=');
    expect(html).toContain('white-space:pre-wrap');
    expect(html).toContain('&lt;img onerror=alert(1)&gt;\nSecond line');
    expect(html).toContain('rel="noopener noreferrer nofollow ugc" href="https://example.test/?a=1&amp;b=2">&lt;b&gt;Site&lt;/b&gt;</a>');
    // A card opens the version it was approved at (listed version 1), not whatever the link shows later; the version is in the path, which an older Orbit does not have
    expect(html).toContain(`href="/a/${artifactId}/v/1"`);
    await prisma.brickTemplate.update({ where: { id: tpl.id }, data: { audience: 'link' } });
    expect((await answer(maker(get, null))).maker.items).toMatchObject([{ brickName: 'Brick' }]);
    await prisma.artifact.update({ where: { id: artifactId }, data: { openScope: 'me' } });
    expect((await answer(maker(get, null))).maker).toMatchObject({ pin: null, items: [], collections: [{ entries: [] }] });
    // A game from before every page was on can still ask to hide it: refused
    await answer(maker({ action: 'disable' }, author), 410);
    expect((await render()).status).toBe(200);
    await answer(collection({ action: 'private', id }, author));
    expect((await render()).status).toBe(404);
  });

  it('erases galleries on account deletion', async () => {
    const person = await makePerson('Aliya');
    const id = await createFor(person);
    await answer(maker({ action: 'save', handle: 'aliya-' + tag, enabled: true, name: 'Aliya' }, person));
    await prisma.user.delete({ where: { id: person.id } });
    expect(await prisma.discoverMaker.findUnique({ where: { userId: person.id } })).toBeNull();
    expect(await prisma.discoverCollection.findUnique({ where: { id } })).toBeNull();
  });
  it('hides a banned maker’s page and a banned owner’s public collections, and brings them back when the ban ends', async () => {
    const author = await makePerson('Banu');
    const artifactId = await page(author);
    const id = await createFor(author);
    await answer(collection({ action: 'add', id, ...ref(artifactId) }, author));
    await answer(collection({ action: 'publish', id }, author));
    expect(await pass(id, await revision(id))).toBe(true);
    const name = 'banu-' + tag;
    await answer(maker({ action: 'save', handle: name, name: 'Banu', enabled: true }, author));
    const get = { action: 'get', handle: name };
    expect((await answer(maker(get, null))).maker.collections).toHaveLength(1);
    expect((await live(id)).entries).toHaveLength(1);
    const ban = await prisma.ban.create({ data: { userId: author.id, worldId: null, universeId: null, isActive: true, reason: 'test' } });
    try {
      await answer(maker(get, null), 404);
      await answer(maker({ action: 'visit', userId: author.uuid }, null), 404);
      await answer(maker({ action: 'preview' }, author), 404);
      await answer(collection({ action: 'get', id }, null), 404);
      expect((await answer(collection({ action: 'curated' }, null))).collections.some((row: { id: string }) => row.id === id)).toBe(false);
    } finally {
      await prisma.ban.delete({ where: { id: ban.id } });
    }
    expect((await answer(maker(get, null))).maker.name).toBe('Banu');
    expect((await live(id)).entries).toHaveLength(1);
  });

  it('serves a pin only while it is the published version the maker still has open, chosen for this publication', async () => {
    const author = await makePerson('Pinner');
    const artifactId = await page(author);
    const name = 'pinner-' + tag;
    await answer(maker({ action: 'save', handle: name, name: 'Pinner', enabled: true }, author));
    const pin = { artifactId, version: 1, title: 'Pixel Quiz', kind: 'app', why: 'An example' };
    await choosePin(author, artifactId);
    const get = { action: 'get', handle: name };
    // The owner's read: theirs is there also while nothing on it is public
    const shown = async () => (await answer(maker(get, author))).maker.pin;
    expect(await shown()).toEqual(pin);
    await publish(artifactId, 2); // the pin names version 1, which is no longer the published one
    expect(await shown()).toBeNull();
    await publish(artifactId, 1);
    // Published again, it is on the page once it is back on Discover, under the title that passed the check
    expect(await shown()).toBeNull();
    await passCheck(artifactId);
    const republished = { ...pin, title: 'Game 1' }; // publishing again sets the published title
    expect(await shown()).toEqual(republished);
    // The same version withdrawn and published again is a new publication: the old pin stays withdrawn until the maker chooses again.
    await prisma.artifact.update({ where: { id: artifactId }, data: { publishedAt: new Date('2027-01-02T00:00:00Z') } });
    expect(await shown()).toBeNull();
    await choosePin(author, artifactId);
    expect(await shown()).toEqual(republished);
    // A moderation hold on the page changes none of its fields, and takes the pin away; so does the maker unpinning it.
    await prisma.discoverItem.update({ where: { artifactId }, data: { universeHold: 'policy' } });
    expect(await shown()).toBeNull();
    await prisma.discoverItem.update({ where: { artifactId }, data: { universeHold: null } });
    expect(await shown()).toEqual(republished);
    await prisma.dailyProfilePin.deleteMany({ where: { userId: author.id } });
    expect(await shown()).toBeNull();
    await choosePin(author, artifactId);
    const stranger = await makePerson('Stranger');
    await prisma.artifact.update({ where: { id: artifactId }, data: { ownerId: stranger.id } });
    expect(await shown()).toBeNull();
  });

  it('decides the pin in the same snapshot as the rest of the page, so a withdrawal that lands between two reads cannot show an old pin', async () => {
    const author = await makePerson('Racer');
    const artifactId = await page(author);
    const name = 'racer-' + tag;
    await answer(maker({ action: 'save', handle: name, name: 'Racer', enabled: true }, author));
    await choosePin(author, artifactId);
    const get = { action: 'get', handle: name };
    // Republish the same version right after the page's pin is first looked at: one snapshot gives one answer (the old publication's pin,
    // whole, or none), never a pin that mixes the read from before with the page from after.
    const original = prisma.$transaction.bind(prisma);
    let republished = false;
    const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((run: unknown, ...rest: unknown[]) => {
      if (typeof run !== 'function' || republished) return (original as (...args: unknown[]) => unknown)(run, ...rest);
      return (original as (...args: unknown[]) => unknown)(async (tx: { dailyProfilePin: { findMany: (...args: unknown[]) => Promise<unknown> } }) => {
        const wrapped = new Proxy(tx, { get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver);
          if (property !== 'dailyProfilePin') return value;
          return new Proxy(value as object, { get(delegate, method) {
            const call = Reflect.get(delegate, method);
            if (method !== 'findMany') return call;
            return async (...args: unknown[]) => {
              const rows = await (call as (...a: unknown[]) => Promise<unknown>).apply(delegate, args);
              if (!republished) {
                republished = true;
                await prisma.artifact.update({ where: { id: artifactId }, data: { publishedAt: new Date('2027-02-03T00:00:00Z') } });
              }
              return rows;
            };
          } });
        } });
        return (run as (tx: unknown) => Promise<unknown>)(wrapped);
      }, ...rest);
    }) as never);
    try {
      expect((await answer(maker(get, null))).maker.pin).toEqual({ artifactId, version: 1, title: 'Pixel Quiz', kind: 'app', why: 'An example' });
    } finally {
      spy.mockRestore();
    }
    expect(republished).toBe(true);
    expect((await answer(maker(get, null))).maker.pin).toBeNull();
  });

  it('credits a page to the Brick it was made with, and keeps work with no name off the maker page', async () => {
    const author = await makePerson('Credit'), other = await makePerson('Bystander');
    const brick = await createBrick({ ownerId: other.id, name: 'Other live Brick', description: 'Quiz', characterTextureId: 'brick-red', chatInstructions: 'Private text', hello: 'Hi' });
    bots.push(brick.id);
    const template = await prisma.brickTemplate.create({ data: { makerId: other.id, botId: brick.id, versions: { create: { number: 1, name: 'Their recipe', contentHash: randomUUID() } } } });
    subjects.push(template.id);
    await list({ kind: 'brick_template', id: template.id }, other);
    const artifactId = await page(author, true, brick.id); // made with a Brick that is somebody else's
    const name = 'credit-' + tag;
    await answer(maker({ action: 'save', handle: name, name: 'Credit', enabled: true }, author));
    const { maker: visitor } = await answer(maker({ action: 'get', handle: name }, null));
    expect(visitor.items).toEqual([expect.objectContaining({ subjectId: artifactId, brickName: 'Brick' })]);
    expect(JSON.stringify(visitor)).not.toContain('Their recipe');
    await nameSwitch(author.id, false);
    await answer(maker({ action: 'get', handle: name }, null), 404);
    expect((await answer(maker({ action: 'get', handle: name }, author))).maker.items).toEqual([]);
  });

  it('leaves out work of an account that is a guest, in every public and curated read', async () => {
    const wanderer = await makePerson('Wanderer');
    const artifactId = await page(wanderer);
    const user = { ...sara, isSuperAdmin: true, tags: [] };
    jest.mocked(getSessionUser).mockResolvedValue(user);
    const candidates = async () => (await answer(admin({ action: 'candidates' }))).items.map((item: { subjectId: string }) => item.subjectId);
    expect(await candidates()).toContain(artifactId);
    await prisma.user.update({ where: { id: wanderer.id }, data: { isGuest: true } });
    expect(await candidates()).not.toContain(artifactId);
  });

  it('credits by the name in the profile, and a rename shows on the page and in credits', async () => {
    const author = await makePerson('Private Account Name');
    const artifactId = await page(author);
    const id = await createFor(author);
    await answer(collection({ action: 'add', id, ...ref(artifactId) }, author));
    await answer(collection({ action: 'publish', id }, author));
    expect(await pass(id, await revision(id))).toBe(true);
    const name = 'shown-' + tag;
    const entry = async () => (await live(id)).entries[0];
    const shown = async () => (await answer(maker({ action: 'get', handle: name }, null))).maker;
    // No page row yet: named, with nowhere to lead
    expect(await entry()).toMatchObject({ makerName: 'Private Account Name', makerHandle: null, brickName: 'Brick' });
    expect(await answer(saveProfile(author, { address: name }))).toMatchObject({ name: 'Private Account Name', address: name });
    await answer(saveProfile(author, { name: 'Renamed' }));
    expect(await entry()).toMatchObject({ makerName: 'Renamed', makerHandle: name });
    expect((await live(id)).ownerName).toBe('Renamed');
    expect((await shown()).name).toBe('Renamed');
    await nameSwitch(author.id, false);
    expect(await entry()).toMatchObject({ makerName: null, makerHandle: null, brickName: 'Brick' });
    expect(JSON.stringify((await live(id)).entries)).not.toContain('Renamed');
  });

  describe('two open profile editors', () => {
    const oldLink = [{ label: 'Old link', url: 'https://example.invalid/old' }];
    /** A maker with an address, a line, a link and something public, so a visitor can open their page. */
    async function maker2(account: string) {
      const { author, id } = await listedAuthor(account);
      const address = account.toLowerCase() + '-' + tag;
      await answer(saveProfile(author, { address, bio: 'Old bio', links: oldLink }));
      return { author, id, address, opened: await loadedProfile(author) };
    }
    const visitorSees = async (address: string) => (await answer(maker({ action: 'get', handle: address }, null))).maker;
    const refused = { code: 'profile_changed', error: expect.stringContaining('Reload') };

    it.each(['the edit', 'the address'])('keeps a removed link removed when %s is saved first', async (first) => {
      const { author, address, opened } = await maker2(first === 'the edit' ? 'EditFirst' : 'AddressFirst');
      const edit = () => answer(sendProfile(author, { bio: 'Latest public bio', links: [], loaded: { bio: opened.bio, links: opened.links } }));
      const move = () => answer(sendProfile(author, { address: 'new-' + address, loaded: { address } }));
      for (const save of first === 'the edit' ? [edit, move] : [move, edit]) await save();
      expect(await visitorSees('new-' + address)).toMatchObject({ bio: 'Latest public bio', links: [] });
    });

    it('refuses whole a tab from before this release that sends words since changed, and takes it after a reload', async () => {
      const { author, address, opened } = await maker2('Before');
      await answer(saveProfile(author, { bio: 'Latest public bio', links: [] }));
      const stale = { bio: opened.bio, links: opened.links, address: 'moved-' + address };
      expect(await answer(sendProfile(author, stale), 409)).toEqual(refused);
      expect(await loadedProfile(author)).toMatchObject({ bio: 'Latest public bio', links: [], address });
      // Sending what the profile already says loses nothing
      await answer(sendProfile(author, { bio: 'Latest public bio', links: [] }));
      await answer(saveProfile(author, { address: 'moved-' + address }));
      expect(await visitorSees('moved-' + address)).toMatchObject({ bio: 'Latest public bio', links: [] });
    });

    it('refuses a change typed over words since changed, with nothing else of that save', async () => {
      const { author, address, opened } = await maker2('Typed');
      await answer(saveProfile(author, { name: 'Newer name', bio: 'Newer bio' }));
      for (const change of [
        { name: 'Stale name', loaded: { name: opened.name } },
        { bio: 'Stale bio', loaded: { bio: opened.bio } },
        { bio: 'Stale bio', address: 'stale-' + address, loaded: { bio: opened.bio, address } },
      ]) {
        expect(await answer(sendProfile(author, change), 409)).toEqual(refused);
      }
      expect(await loadedProfile(author)).toMatchObject({ name: 'Newer name', bio: 'Newer bio', links: oldLink, address });
      // The links were not changed elsewhere: an older tab's change to them stands, beside the newer words
      await answer(sendProfile(author, { links: [], loaded: { links: opened.links } }));
      expect(await loadedProfile(author)).toMatchObject({ name: 'Newer name', bio: 'Newer bio', links: [] });
    });

    it('clears what is cleared on purpose, keeps what is left out, and takes the same save twice', async () => {
      const { author, address, opened } = await maker2('Clearer');
      const clear = { bio: null, links: [], loaded: { bio: opened.bio, links: opened.links } };
      await answer(sendProfile(author, clear));
      // The answer was lost and the editor sends it again
      await answer(sendProfile(author, clear));
      expect(await loadedProfile(author)).toMatchObject({ name: 'Clearer', bio: '', links: [], address });
    });

    it('saves nothing of a change whose address someone else holds', async () => {
      const { author: holder } = await maker2('Holder2');
      const { author, address, opened } = await maker2('Wanting2');
      const theirs = (await loadedProfile(holder)).address;
      const body = { bio: 'Not saved', links: [], address: theirs, loaded: { bio: opened.bio, links: opened.links, address } };
      expect(await answer(sendProfile(author, body), 409)).toEqual({ error: 'handle_taken', field: 'address' });
      expect(await loadedProfile(author)).toMatchObject({ bio: 'Old bio', links: oldLink, address });
    });
  });

  /** A page as Orbit 0.5.11 saved it. */
  const olderPage = (userId: string, address: string, name: string, bio: string, enabled: boolean) =>
    prisma.$executeRaw`INSERT INTO discover_makers (user_id, handle, name, bio, enabled) VALUES (${userId}, ${address}, ${name}, ${bio}, ${enabled})`;
  async function listedAuthor(account: string) {
    const author = await makePerson(account);
    const artifactId = await page(author);
    const id = await createFor(author);
    await answer(collection({ action: 'add', id, ...ref(artifactId) }, author));
    await answer(collection({ action: 'publish', id }, author));
    expect(await pass(id, await revision(id))).toBe(true);
    return { author, id };
  }
  /** Every place that names the person: their page, its form in a game, and both kinds of credit. */
  async function namedAs(author: Person, id: string, address: string, name: string) {
    expect((await answer(maker({ action: 'get', handle: address }, null))).maker.name).toBe(name);
    expect((await answer(maker({ action: 'me' }, author))).profile).toMatchObject({ name, enabled: true });
    expect((await live(id)).entries[0]).toMatchObject({ makerName: name, makerHandle: address });
    expect((await live(id)).ownerName).toBe(name);
  }

  it('keeps a pen name saved on a page until its owner next saves their profile', async () => {
    const { author, id } = await listedAuthor('Own Name');
    const address = 'pen-' + tag;
    await olderPage(author.id, address, 'Nightowl', '', true);
    await namedAs(author, id, address, 'Nightowl');
    // The form is told which name others still see
    expect(await readProfile(author)).toMatchObject({ name: 'Own Name', address, pageName: 'Nightowl' });
    await answer(maker({ action: 'disable' }, author), 410);
    await answer(maker({ action: 'save', handle: address, name: 'Nightowl' }, author));
    await namedAs(author, id, address, 'Nightowl');
    // Saving the profile, whatever it changes, ends it
    await answer(saveProfile(author, { bio: 'New line' }));
    await namedAs(author, id, address, 'Own Name');
    expect((await answer(maker({ action: 'get', handle: address }, null))).maker.bio).toBe('New line');
    expect((await readProfile(author)).pageName).toBeNull();
  });

  it('never shows the words of a page that was off, or a name that is an email address', async () => {
    const { author, id } = await listedAuthor('Older');
    const address = 'older-' + tag;
    await olderPage(author.id, address, 'Pen name', 'Private line', false);
    const hidden = async () => {
      await namedAs(author, id, address, 'Older');
      const answered = JSON.stringify([await answer(maker({ action: 'get', handle: address }, null)), await answer(maker({ action: 'me' }, author)),
        await readProfile(author)]);
      expect(answered).not.toContain('Pen name');
      expect(answered).not.toContain('Private line');
    };
    await hidden();
    // Saving the form of an older game as it stands brings none of it back
    await answer(maker({ action: 'save', handle: address, name: 'Older', bio: '' }, author));
    await answer(saveProfile(author, {}));
    await hidden();
    await prisma.discoverMaker.update({ where: { userId: author.id }, data: { name: 'someone.else@example.test', enabled: true } });
    await namedAs(author, id, address, 'Older');
    await prisma.user.update({ where: { id: author.id }, data: { name: 'older.private@example.test' } });
    expect((await answer(maker({ action: 'get', handle: address }, null))).maker.name).toBe(address);
    expect((await live(id)).entries[0]).toMatchObject({ makerName: null, makerHandle: null });
  });

  /** The whole form of a game from before one profile, as it sends it on every save. */
  const formSave = (person: Person, handle: string, name: string, bio: string, expected = 200) =>
    answer(maker({ action: 'save', handle, name, bio, enabled: true }, person), expected);
  const words = async (person: Person) => (await answer(maker({ action: 'me' }, person))).profile;

  it('takes only the address from the form of an older game, and refuses whole a save that carries other words', async () => {
    const author = await makePerson('Form Owner');
    const address = 'form-' + tag;
    await answer(saveProfile(author, { address, bio: 'First line\nSecond line' }));
    const before = await prisma.visitCard.findUniqueOrThrow({ where: { userId: author.id } });
    await formSave(author, 'form-moved-' + tag, 'Form Owner', 'First line\nSecond line');
    for (const [name, bio] of [['Typed Name', 'First line\nSecond line'], ['Form Owner', 'Typed line'], ['Form Owner', '']]) {
      expect(await formSave(author, 'form-other-' + tag, name, bio, 410)).toEqual({ error: 'edit_in_profile' });
    }
    await answer(maker({ action: 'save', handle: 'form-other-' + tag, name: 'Form Owner', bio: 'First line\nSecond line', enabled: false }, author), 410);
    expect(await words(author)).toMatchObject({ handle: 'form-moved-' + tag, name: 'Form Owner', bio: 'First line\nSecond line' });
    expect(await prisma.visitCard.findUniqueOrThrow({ where: { userId: author.id } })).toEqual(before);
    expect(await prisma.discoverMaker.findUniqueOrThrow({ where: { userId: author.id } })).toMatchObject({ name: '', bio: '', enabled: false });
  });

  it('keeps a retired pen name retired when a form filled before the rename changes the line', async () => {
    const { author, id } = await listedAuthor('Retired');
    const address = 'retired-' + tag;
    await olderPage(author.id, address, 'Star', 'My line', true);
    await prisma.visitCard.update({ where: { userId: author.id }, data: { bio: 'My line' } });
    expect(await words(author)).toMatchObject({ name: 'Star', bio: 'My line' });
    await answer(saveProfile(author, { name: 'Retired2', bio: 'My line' }));
    await formSave(author, address, 'Star', 'Edited in the old tab', 410);
    await namedAs(author, id, address, 'Retired2');
    expect(await words(author)).toMatchObject({ bio: 'My line' });
  });

  it('keeps a newer line when a form filled before it changes the name', async () => {
    const author = await makePerson('Line Keeper');
    const address = 'keeper-' + tag;
    await prisma.discoverMaker.create({ data: { userId: author.id, handle: address, name: '' } });
    await prisma.discoverMaker.update({ where: { userId: author.id }, data: { bio: 'Q before copy' } });
    await answer(saveProfile(author, { bio: 'fresh bio A' }));
    expect(await words(author)).toMatchObject({ bio: 'fresh bio A' });
    await answer(saveProfile(author, { bio: 'fresh bio B' }));
    await formSave(author, address, 'New author', 'fresh bio A', 410);
    expect(await words(author)).toMatchObject({ name: 'Line Keeper', bio: 'fresh bio B' });
  });

  /** A save as the Orbit being replaced writes it: the maker row, and nothing of the profile. */
  const olderSave = (userId: string, name: string, bio: string, enabled: boolean) =>
    prisma.discoverMaker.update({ where: { userId }, data: { name, bio, enabled } });
  const lineOf = async (userId: string) => (await prisma.visitCard.findUnique({ where: { userId } }))?.bio ?? null;

  it('carries the line an older Orbit saves after the copy into the profile, in the order the saves were made', async () => {
    const { author, id } = await listedAuthor('Late Writer');
    const address = 'late-' + tag;
    await olderPage(author.id, address, 'Late Writer', 'before', true);
    // The copy leaves a page with the account's own name off, and the older Orbit saves over it
    await prisma.discoverMaker.update({ where: { userId: author.id }, data: { enabled: false } });
    await olderSave(author.id, 'Late Writer', 'after', false);
    expect(await lineOf(author.id)).toBe('after');
    // A later profile edit stands when the older Orbit saves again without changing its line
    await answer(saveProfile(author, { bio: 'In the profile', links: [{ label: 'Kept', url: 'https://example.test/' }] }));
    await olderSave(author.id, 'Late Writer', 'after', true);
    expect(await lineOf(author.id)).toBe('In the profile');
    await olderSave(author.id, 'Late Writer', 'newest', true);
    expect(await lineOf(author.id)).toBe('newest');
    expect((await prisma.visitCard.findUniqueOrThrow({ where: { userId: author.id } })).links).toEqual([{ label: 'Kept', url: 'https://example.test/' }]);
    await olderSave(author.id, 'Late Writer', '', true);
    expect(await lineOf(author.id)).toBeNull();
    // A rename by either Orbit takes a page that shows the account's name with it
    await prisma.user.update({ where: { id: author.id }, data: { name: 'New Writer' } });
    await namedAs(author, id, address, 'New Writer');
    // Still on for the older Orbit, under the new name
    expect(await prisma.discoverMaker.findUniqueOrThrow({ where: { userId: author.id } })).toMatchObject({ name: 'New Writer', enabled: true });
    await prisma.user.update({ where: { id: author.id }, data: { name: 'writer.private@example.test' } });
    expect(await prisma.discoverMaker.findUniqueOrThrow({ where: { userId: author.id } })).toMatchObject({ name: 'New Writer', enabled: false });
  });

  it('keeps the words of a page that is off out of the profile when an older Orbit saves them', async () => {
    const author = await makePerson('Still Off');
    await prisma.discoverMaker.create({ data: { userId: author.id, handle: 'off-' + tag, name: 'Pen', bio: '' } });
    await olderSave(author.id, 'Pen', 'Private line', false);
    expect(await lineOf(author.id)).toBeNull();
    await prisma.visitCard.create({ data: { userId: author.id, bio: 'Own line', links: [] } });
    await olderSave(author.id, 'Pen', '', false);
    expect(await lineOf(author.id)).toBe('Own line');
  });

  it('takes the line of a page an older Orbit turns on into a profile that says nothing', async () => {
    const author = await makePerson('Turned On');
    await prisma.discoverMaker.create({ data: { userId: author.id, handle: 'turned-' + tag, name: 'Owl', bio: '' } });
    await olderSave(author.id, 'Owl', 'Saved while off', false);
    expect(await lineOf(author.id)).toBeNull();
    await olderSave(author.id, 'Owl', 'Saved while off', true);
    expect(await lineOf(author.id)).toBe('Saved while off');
    // Turned on again with the same line, it leaves a line the profile has by then
    await answer(saveProfile(author, { bio: 'In the profile' }));
    await olderSave(author.id, 'Owl', 'Saved while off', false);
    await olderSave(author.id, 'Owl', 'Saved while off', true);
    expect(await lineOf(author.id)).toBe('In the profile');
  });

  it('keeps a first line and pen name typed where the older Orbit shows an unnamed page as off', async () => {
    for (const [account, shown, address] of [['Auto Row', '', 'auto-' + tag], ['Own Row', 'Own Row', 'own-' + tag]] as const) {
      const author = await makePerson(account);
      await prisma.discoverMaker.create({ data: { userId: author.id, handle: address, name: shown } });
      await olderSave(author.id, 'Pen of ' + account, 'First line', false);
      expect(await lineOf(author.id)).toBe('First line');
      expect((await answer(maker({ action: 'me' }, author))).profile).toMatchObject({ name: 'Pen of ' + account, bio: 'First line' });
    }
    const own = await makePerson('Own Words');
    await prisma.discoverMaker.create({ data: { userId: own.id, handle: 'words-' + tag, name: 'Own Words' } });
    await prisma.visitCard.create({ data: { userId: own.id, bio: 'Already said', links: [] } });
    await olderSave(own.id, 'Own Words', 'Typed on the page', false);
    expect(await lineOf(own.id)).toBe('Already said');
  });

  it('saves neither name, line, links nor address when the address is taken', async () => {
    const holder = await makePerson('Taken'), wanting = await makePerson('Wanting');
    await answer(saveProfile(holder, { address: 'taken-' + tag }));
    await answer(saveProfile(wanting, { address: 'wanting-' + tag, bio: 'Before' }));
    const change = { name: 'New name', bio: 'After', links: [{ label: 'Site', url: 'https://example.test' }] };
    expect(await answer(saveProfile(wanting, { ...change, address: 'Taken-' + tag }), 409)).toEqual({ error: 'handle_taken', field: 'address' });
    await answer(saveProfile(wanting, { ...change, address: 'admin' }), 400);
    expect(await readProfile(wanting)).toMatchObject({ name: wanting.name, bio: 'Before', links: [], address: 'wanting-' + tag });
    // The address already held is no claim, and a free one is taken with the rest; the old one is kept as before
    await answer(saveProfile(wanting, { address: 'wanting-' + tag }));
    expect(await answer(saveProfile(wanting, { ...change, address: 'onward-' + tag }))).toMatchObject({ ...change, address: 'onward-' + tag });
    expect(await prisma.discoverHandleReservation.findUnique({ where: { handle: 'wanting-' + tag } })).toMatchObject({ userId: wanting.id });
  });

  it('gives a page only the web links of a profile', async () => {
    const author = await makePerson('Linker');
    const links = [{ label: 'Bad', url: 'javascript:alert(1)' }, { label: 'Data', url: 'data:text/html,x' }, { label: 'Good', url: 'https://example.test/' }];
    await prisma.visitCard.create({ data: { userId: author.id, links } });
    await page(author);
    await ensureMakerPage(author.id);
    const { handle: address } = await prisma.discoverMaker.findUniqueOrThrow({ where: { userId: author.id } });
    expect((await answer(maker({ action: 'get', handle: address }, null))).maker.links).toEqual([links[2]]);
    const html = await (await makerPage(new Request('https://orbit.example.test/'), { params: Promise.resolve({ handle: address }) })).text();
    expect(html).toContain('href="https://example.test/"');
    expect(html).not.toMatch(/javascript:|data:text/);
  });

  it('moves the line of a page that was on into a profile with none, and leaves every other word where it is', async () => {
    const sql = readFileSync('prisma/migrations/20261231110000_discover_maker_pages_always_on/migration.sql', 'utf8').replace(/--[^\n]*/g, '').trim();
    expect(sql).toMatch(/^SET lock_timeout = '5s';\s+BEGIN;\s+LOCK TABLE "discover_makers" IN SHARE ROW EXCLUSIVE MODE;/);
    expect(sql).toMatch(/COMMIT;\s+RESET lock_timeout;$/);
    const bare = await makePerson('MoveBare'), empty = await makePerson('MoveEmpty'), written = await makePerson('MoveWritten'), off = await makePerson('MoveOff');
    await prisma.visitCard.create({ data: { userId: empty.id, bio: '  ', links: [{ label: 'Kept', url: 'https://example.test/' }] } });
    await prisma.visitCard.create({ data: { userId: written.id, bio: 'In the profile', links: [] } });
    const rollback = new Error('rollback');
    await expect(prisma.$transaction(async tx => {
      // These rows are from before the copy, and from before the trigger that carries an older Orbit's later saves
      await tx.$executeRaw`ALTER TABLE discover_makers DISABLE TRIGGER discover_makers_older_words`;
      for (const [person, name, enabled] of [[bare, bare.name, true], [empty, 'Nightowl', true], [written, written.name, true], [off, off.name, false]] as const) {
        await tx.$executeRaw`INSERT INTO discover_makers (user_id, handle, name, bio, enabled) VALUES (${person.id}, ${person.name.toLowerCase() + tag}, ${name}, ${'Line of ' + person.name}, ${enabled})`;
      }
      // This test's own transaction stands for the migration's
      for (const statement of sql.split(';').filter(part => part.trim() && !/^(BEGIN|COMMIT)$/.test(part.trim()))) await tx.$executeRawUnsafe(statement);
      const after = async (person: Person) => ({
        card: await tx.visitCard.findUnique({ where: { userId: person.id }, select: { bio: true, links: true } }),
        pen: (await tx.discoverMaker.findUniqueOrThrow({ where: { userId: person.id } })).enabled,
      });
      expect(await after(bare)).toEqual({ card: { bio: 'Line of ' + bare.name, links: [] }, pen: false });
      expect(await after(empty)).toEqual({ card: { bio: 'Line of ' + empty.name, links: [{ label: 'Kept', url: 'https://example.test/' }] }, pen: true });
      expect(await after(written)).toEqual({ card: { bio: 'In the profile', links: [] }, pen: false });
      expect(await after(off)).toEqual({ card: null, pen: false });
      throw rollback;
    })).rejects.toBe(rollback);
  });

  it('gives an account an address from the name it goes by, once, and never from an email address', async () => {
    const word = 'Zed' + tag;
    const first = await makePerson(word + ' O\u2019Brien Søren');
    const twin = await makePerson(word + ' Twin');
    await prisma.user.update({ where: { id: twin.id }, data: { name: first.name } });
    const arabic = await makePerson('سارة'), mail = await makePerson('Mailed'), admin1 = await makePerson('Admin');
    await prisma.user.update({ where: { id: arabic.id }, data: { name: 'سارة المطوع' } });
    await prisma.user.update({ where: { id: mail.id }, data: { name: 'someone.private@example.test' } });
    await prisma.user.update({ where: { id: admin1.id }, data: { name: 'Admin' } });
    const address = async (person: Person) => (await prisma.discoverMaker.findUniqueOrThrow({ where: { userId: person.id } })).handle;

    for (const person of [first, twin, arabic, mail, admin1]) expect(await ensureMakerPage(person.id)).toBe(true);
    const base = addressFrom(first.name)!;
    expect(base).toBe(word.toLowerCase() + '-obrien-soren');
    expect(await address(first)).toBe(base);
    expect(await address(twin)).toMatch(new RegExp('^' + base + '-[a-z0-9]{4}$'));
    expect(await address(arabic)).toMatch(/^member-[a-z0-9]{4}$/);
    expect(await address(mail)).toMatch(/^member-[a-z0-9]{4}$/);
    expect(await address(admin1)).toMatch(/^admin-[a-z0-9]{4}$/);
    const before = await address(first);
    expect(await ensureMakerPage(first.id)).toBe(false);
    expect(await address(first)).toBe(before);
    // Nothing is written on a page made automatically, so nothing waits to be saved; the row itself stays off for an Orbit from before
    expect((await answer(maker({ action: 'me' }, first))).profile.enabled).toBe(true);
    expect((await prisma.discoverMaker.findUniqueOrThrow({ where: { userId: first.id } })).enabled).toBe(false);
    // The page goes by the Arabic name; an account named by an email address has no name to show
    expect((await answer(maker({ action: 'preview' }, arabic))).maker.name).toBe('سارة المطوع');
    const nameless = (await answer(maker({ action: 'preview' }, mail))).maker;
    expect(nameless.name).toBe(nameless.handle);
    expect((await answer(maker({ action: 'me' }, mail))).profile.name).toBe('');
    expect(JSON.stringify(nameless)).not.toContain('private');
  });

  it('takes a long name, and a name with no letter to give', () => {
    expect(addressFrom('A'.repeat(80))).toBe('a'.repeat(34));
    expect(addressFrom('a'.repeat(33) + ' b')).toBe('a'.repeat(33));
    for (const none of [null, '', '   ', '1234', 'محمد', 'me@host', 'Sara <sara@example.test>']) expect(addressFrom(none)).toBeNull();
  });

  it('gives no address from a sign-in username that is the first part of the email, and keeps a plain first name', async () => {
    // makePerson gives the account the email `<name><tag>@example.test`
    const username = await makePerson('Mohd.ali92'), firstName = await makePerson('Sarita');
    await prisma.user.update({ where: { id: username.id }, data: { name: username.email.split('@')[0].toUpperCase() } });
    await prisma.user.update({ where: { id: firstName.id }, data: { name: 'Sarita', email: 'sarita@' + tag + '.example.test' } });
    for (const person of [username, firstName]) await ensureMakerPage(person.id);
    const address = async (person: Person) => (await prisma.discoverMaker.findUniqueOrThrow({ where: { userId: person.id } })).handle;
    expect(await address(username)).toMatch(/^member-[a-z0-9]{4}$/);
    expect(await address(firstName)).toMatch(/^sarita(-[a-z0-9]{4})?$/);
    // The name on the page is the one the credit already shows
    expect((await answer(maker({ action: 'preview' }, username))).maker.name).toBe(username.email.split('@')[0].toUpperCase());
    for (const name of ['mohd.ali92', 'mohd_ali', 'ali+x', 'ali-b', 'ali92']) expect(addressFrom(name, name + '@example.test')).toBeNull();
    expect(addressFrom('mohd.ali92', 'someone@example.test')).toBe('mohd-ali92');
    expect(addressFrom('Sara', 'sara@example.test')).toBe('sara');
  });

  it('gives every account that has no page one, at start and again with nothing left to do, and guests none', async () => {
    const person = await makePerson('Existing' + tag), visitor = await makePerson('Passing' + tag);
    await prisma.user.update({ where: { id: visitor.id }, data: { isGuest: true } });
    expect(await runMakerPageStep(2)).toBeGreaterThan(0);
    expect(await prisma.discoverMaker.findUnique({ where: { userId: person.id } })).toMatchObject({ handle: 'existing' + tag, name: '', enabled: false });
    expect(await prisma.discoverMaker.findUnique({ where: { userId: visitor.id } })).toBeNull();
    expect(await ensureMakerPage(visitor.id)).toBe(false);
    expect(await runMakerPageStep(2)).toBe(0);
  });

  it('is there for others once something on it may be seen, and answers like no page at all until then', async () => {
    const author = await makePerson('Always'), stranger = await makePerson('AlwaysStranger');
    const friend = await makePerson('AlwaysFriend'), blocked = await makePerson('AlwaysBlocked');
    await prisma.friendship.create({ data: { ...orderedPair(author.id, friend.id), status: 'accepted', requestedById: friend.id } });
    await prisma.playerBlock.create({ data: { blockerId: author.id, blockedId: blocked.id } });
    await ensureMakerPage(author.id);
    const { handle: address } = await prisma.discoverMaker.findUniqueOrThrow({ where: { userId: author.id } });
    const get = { action: 'get', handle: address };
    const others = [null, stranger, friend, blocked];
    const status = async (expected: number) => {
      for (const person of others) {
        await answer(maker(get, person), expected);
        await answer(maker({ action: 'visit', userId: author.uuid }, person), expected);
      }
      await answer(maker(get, author));
      await answer(maker({ action: 'visit', userId: author.uuid }, author));
    };
    const html = async (value: string) => {
      const response = await makerPage(new Request('https://orbit.example.test/'), { params: Promise.resolve({ handle: value }) });
      return { status: response.status, body: await response.text() };
    };
    await status(404);
    expect(await html(address)).toEqual(await html('nobody-' + tag));
    expect((await html(address)).body).toContain('nothing on it is public right now');
    // A link-only page is not on Discover, pinned or not: it puts nothing on the page
    const linkOnly = await page(author, false);
    await prisma.artifact.update({ where: { id: linkOnly }, data: { openScope: 'link', publishedVersion: 1, publishedTitle: 'Link only', publishedAt: new Date() } });
    await choosePin(author, linkOnly);
    await status(404);
    const artifactId = await page(author);
    await status(200);
    expect((await answer(maker(get, stranger))).maker).toMatchObject({ pin: null, items: [{ subjectId: artifactId, makerHandle: address }] });
    expect(JSON.stringify((await answer(maker(get, stranger))).maker)).not.toContain('Link only');
    expect((await html(address)).status).toBe(200);
    await prisma.discoverItem.update({ where: { artifactId }, data: { universeHold: 'policy' } });
    await status(404);
    await prisma.discoverItem.update({ where: { artifactId }, data: { universeHold: null } });
    await status(200);
    await nameSwitch(author.id, false);
    await status(404);
    expect((await answer(maker({ action: 'preview' }, author))).maker).toMatchObject({ items: [], pin: null });
  });

  it('shows a person their own Bricks and creations with where each one is, and nobody else’s', async () => {
    const owner = await makePerson('YoursOwner');
    const other = await makePerson('YoursOther');
    const brick = await createBrick({ ownerId: owner.id, name: 'Scout', description: 'Plans trips', characterTextureId: 'brick-teal', chatInstructions: 'Private text', hello: 'Hi' });
    bots.push(brick.id);
    const listedPage = await page(owner, true, brick.id);
    const privatePage = await page(owner, false, brick.id);
    await page(other);
    await choosePin(owner, listedPage, '');

    const { yours } = await answer(maker({ action: 'yours' }, owner));
    expect(yours).toMatchObject({ name: owner.name, open: true, nameOff: false, total: 2, next: null });
    expect(yours.bricks).toEqual([expect.objectContaining({ id: brick.id, name: 'Scout', line: 'Plans trips', made: 2 })]);
    // The pinned creation comes first
    expect(yours.items.map((item: { id: string }) => item.id)).toEqual([listedPage, privatePage]);
    // No category chosen: the card names "New", as the Share panel does
    expect(yours.items[0]).toMatchObject({ discover: { state: 'on_discover', version: 1, shelf: { en: 'New', ar: 'جديد' } }, published: true, teams: [], pin: { version: 1, why: '' } });
    expect(yours.items[1]).toMatchObject({ openScope: 'me', published: false, teams: [] });
    expect(yours.items[1].discover).toBeUndefined();
    expect(JSON.stringify(yours)).not.toContain('Private text');
    // The listed page has a draft (2) saved over what is published (1): Discover keeps the published one
    expect(yours.items[0]).toMatchObject({ version: 2, discover: { version: 1 } });
    // Listed, then taken back: the published number stays on the row, and nobody else sees it any more
    for (const openScope of ['me', 'chat']) {
      await prisma.$transaction(async tx => {
        await tx.artifact.update({ where: { id: listedPage }, data: { openScope } });
        await reconcileDiscover(tx, { kind: 'artifact', id: listedPage }, { now: new Date() });
      });
      const back = (await answer(maker({ action: 'yours' }, owner))).yours.items.find((item: { id: string }) => item.id === listedPage);
      expect(back).toMatchObject({ openScope, published: false, teams: [] });
      expect(back.discover).toBeUndefined();
    }
    await prisma.$transaction(async tx => {
      await tx.artifact.update({ where: { id: listedPage }, data: { openScope: 'link' } });
      await reconcileDiscover(tx, { kind: 'artifact', id: listedPage }, { now: new Date() });
    });

    expect((await answer(maker({ action: 'yours', limit: 1 }, owner))).yours).toMatchObject({ total: 2, next: 1, items: [{ id: listedPage }] });
    expect((await answer(maker({ action: 'yours', limit: 1, offset: 1 }, owner))).yours).toMatchObject({ next: null, items: [{ id: privatePage }] });
    expect((await answer(maker({ action: 'yours' }, other))).yours.items.map((item: { id: string }) => item.id)).not.toContain(privatePage);
    await answer(maker({ action: 'yours' }, null), 404);
    // "See all" searches titles, whatever their letter case
    const title = (await prisma.artifact.findUniqueOrThrow({ where: { id: privatePage } })).title;
    expect((await answer(maker({ action: 'yours', q: title.toUpperCase() }, owner))).yours.items.map((item: { id: string }) => item.id)).toContain(privatePage);
    expect((await answer(maker({ action: 'yours', q: 'no such title' }, owner))).yours).toMatchObject({ total: 0, items: [], next: null });

    await nameSwitch(owner.id, false);
    expect((await answer(maker({ action: 'yours' }, owner))).yours).toMatchObject({ open: false, nameOff: true });
  });

  it('gives a visitor in the game only the Bricks they may already see, and who to send a friend request to', async () => {
    const owner = await makePerson('SeenOwner');
    const visitor = await makePerson('SeenVisitor');
    const brick = await createBrick({ ownerId: owner.id, name: 'Coach', description: 'Quiz', characterTextureId: 'brick-red', chatInstructions: 'Private text', hello: 'Hi' });
    bots.push(brick.id);
    await page(owner, true, brick.id);
    const { handle: address } = await prisma.discoverMaker.findFirstOrThrow({ where: { userId: owner.id } }).catch(async () => {
      await ensureMakerPage(owner.id);
      return prisma.discoverMaker.findFirstOrThrow({ where: { userId: owner.id } });
    });
    const get = { action: 'get', handle: address };

    // A Brick they have never come across and cannot reach is not there
    const seen = (await answer(maker(get, visitor))).maker;
    expect(seen.bricks).toEqual([]);
    expect(seen.person).toBe(owner.uuid);
    // The owner sees their own, and the preview is a stranger’s view with nobody to add
    expect((await answer(maker(get, owner))).maker.bricks).toEqual([expect.objectContaining({ id: brick.id })]);
    const preview = (await answer(maker({ action: 'preview' }, owner))).maker;
    expect(preview.bricks).toEqual([]);
    expect(preview.person).toBeUndefined();
    // A guest and the public web page get neither
    const guestView = (await answer(maker(get, null))).maker;
    expect(guestView.person).toBeUndefined();
    expect(guestView.bricks).toBeUndefined();
  });

  it('puts the creation pinned last at the top, and pins from before that was recorded after the others', async () => {
    const owner = await makePerson('PinOrder');
    const first = await page(owner);
    const second = await page(owner);
    const pin = (artifactId: string, why: string) => prisma.$transaction(tx => savePin(tx, owner.id, artifactId, 1, why));
    const order = async () => (await pin(second, 'Two')).pins.map(one => one.artifactId);
    await prisma.dailyPublisher.upsert({ where: { userId: owner.id }, create: { userId: owner.id, timeZone: 'UTC' }, update: {} });
    await pin(first, 'One');
    expect(await order()).toEqual([second, first]);
    expect((await answer(maker({ action: 'yours' }, owner))).yours.items[0].id).toBe(second);
    // Saving a pin's words again pins it anew
    expect((await pin(first, 'One again')).pins.map(one => one.artifactId)).toEqual([first, second]);
    expect((await answer(maker({ action: 'yours' }, owner))).yours.items[0].id).toBe(first);
    await prisma.dailyProfilePin.update({ where: { userId_artifactId: { userId: owner.id, artifactId: first } }, data: { pinnedAt: null } });
    expect((await prisma.$transaction(tx => publicPins(tx, owner.id))).pins.map(one => one.artifactId)).toEqual([second, first]);
  });

  it('shows every Brick a person has, and offers nobody to add across a block', async () => {
    const owner = await makePerson('ManyOwner');
    const visitor = await makePerson('ManyVisitor');
    await page(owner);
    await ensureMakerPage(owner.id);
    const { handle: address } = await prisma.discoverMaker.findFirstOrThrow({ where: { userId: owner.id } });
    const many = 31;
    for (let n = 0; n < many; n++) {
      const brick = await createBrick({ ownerId: owner.id, name: 'Helper ' + n, chatInstructions: 'Private text', hello: 'Hi' });
      bots.push(brick.id);
      // Each one met and written to by the visitor, so each may be seen by them
      await prisma.brickMet.create({ data: { botId: brick.id, userId: visitor.id, metAt: new Date(), lastMetAt: new Date(), dmAt: new Date() } });
    }
    expect((await answer(maker({ action: 'yours' }, owner))).yours.bricks).toHaveLength(many);
    const get = { action: 'get', handle: address };
    const before = (await answer(maker(get, visitor))).maker;
    expect(before.bricks).toHaveLength(many);
    expect(before.person).toBe(owner.uuid);
    for (const [blockerId, blockedId] of [[owner.id, visitor.id], [visitor.id, owner.id]]) {
      await prisma.playerBlock.create({ data: { blockerId, blockedId } });
      const across = (await answer(maker(get, visitor))).maker;
      expect(across.person).toBeUndefined();
      expect(across.bricks).toEqual([]);
      await prisma.playerBlock.deleteMany({ where: { blockerId, blockedId } });
    }
  });

  it('limits how many collections one member can make, but not another member or a curator', async () => {
    const maker1 = await makePerson('Collector');
    await prisma.discoverCollection.createMany({ data: Array.from({ length: MAX_COLLECTIONS }, (_, index) => ({ id: randomUUID(), ownerId: maker1.id, title: 'Set ' + index })) });
    await answer(collection({ action: 'create', title: 'One too many' }, maker1), 409);
    expect(await prisma.discoverCollection.count({ where: { ownerId: maker1.id } })).toBe(MAX_COLLECTIONS);
    const first = await prisma.discoverCollection.findFirstOrThrow({ where: { ownerId: maker1.id } });
    await answer(collection({ action: 'delete', id: first.id }, maker1));
    const race = await Promise.all([collection({ action: 'create', title: 'A' }, maker1), collection({ action: 'create', title: 'B' }, maker1)]);
    expect(race.map(response => response.status).sort()).toEqual([200, 409]);
    expect(await prisma.discoverCollection.count({ where: { ownerId: maker1.id } })).toBe(MAX_COLLECTIONS);
    await createFor(omar);
    // Curated rows belong to Universe: they never use up a member's places ...
    const curator = await makePerson('Curator');
    await prisma.discoverCollection.createMany({ data: Array.from({ length: MAX_COLLECTIONS }, (_, index) => ({ id: randomUUID(), ownerId: curator.id, title: 'Curated ' + index, curated: true })) });
    await createFor(curator);
    // ... and a curator whose own collections are full can still curate.
    await prisma.discoverCollection.createMany({ data: Array.from({ length: MAX_COLLECTIONS }, (_, index) => ({ id: randomUUID(), ownerId: sara.id, title: 'Mine ' + index })) });
    await answer(collection({ action: 'create', title: 'One too many' }, sara), 409);
    jest.mocked(getSessionUser).mockResolvedValue({ ...sara, isSuperAdmin: true, tags: [] });
    expect((await answer(admin({ action: 'create', title: 'Another curated row' }))).collection.curated).toBe(true);
  });
});

async function createFor(person: Person): Promise<string> {
  return (await answer(collection({ action: 'create', title: 'Games' }, person))).collection.id;
}
