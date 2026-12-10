/**
 * The team Library against a real database: every rule of brief 2 (discover-build-10-dec) as a test. The bucket is in memory.
 * Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest --runInBand __tests__/api/library-db.test.ts
 */
import { randomUUID } from 'node:crypto';

import { prisma } from '@/lib/db';
import { ensureBuiltInRoles } from '@/lib/roles';
import { flag } from '@/lib/permissions';
import { joinUniverse, leaveUniverse } from '@/lib/universe-members';
import { ArtifactError } from '@/lib/artifacts';
import { servePrivateFile } from '@/lib/artifact-service';
import {
  addTeamCopy,
  createShelf,
  deleteShelf,
  deleteTeamCopy,
  libraryAccess,
  libraryFileKeysOf,
  listShelves,
  listTeamCopyVersions,
  listTeamLibrary,
  openTeamCopy,
  placeOnShelf,
  readTeamCopyForBrick,
  removeLibraryFiles,
  removeFromShelf,
  renameShelf,
  reorderShelf,
  restoreTeamCopy,
  serveLibraryFile,
  updateTeamCopy,
  withdrawTeamCopy,
} from '@/lib/library-service';
import { servePassFile } from '@/lib/pass-files';
import { db as store, fakeFiles } from '../helpers/artifacts-db';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const ctx = () => ({ files: fakeFiles, now: new Date() });
const people: Record<string, { id: string; email: string; name: string }> = {};
const universes: Record<string, string> = {};
const orbit = process.env.NEXT_PUBLIC_API_URL;
const retry = process.env.ARTIFACT_PASS_RETRY_SECONDS;

const personOf = (who: string) => ({ signedIn: true, identifier: people[who].email, name: people[who].name });

async function makeUser(who: string, extra: { isGuest?: boolean } = {}) {
  const user = await prisma.user.create({ data: { uuid: `${who}-${tag}`, email: `${who}-${tag}@example.test`, name: who, ...extra } });
  people[who] = { id: user.id, email: user.email as string, name: who };
}

async function makeUniverse(key: string, owner: string) {
  const universe = await prisma.universe.create({ data: { slug: `lib-${key}-${tag}`, name: `Team ${key}`, ownerId: people[owner].id, isPublic: false } });
  await ensureBuiltInRoles(prisma, universe.id);
  universes[key] = universe.id;
  return universe.id;
}

/** Joins a Universe as a Member (everywhere), and with a built-in role when one is named. */
async function join(universeKey: string, who: string, role?: 'admin' | 'editor') {
  const universeId = universes[universeKey];
  const found = role ? await prisma.role.findFirstOrThrow({ where: { universeId, key: role } }) : null;
  await joinUniverse(prisma, { universeId, userId: people[who].id, worlds: { allWorlds: true, worldIds: [] }, roles: found ? [{ roleId: found.id, scope: { allWorlds: true, worldIds: [] } }] : [] });
}

let made = 0;
/** One personal artifact of `who` with `versions` versions, each its own text; `media` rides on the latest. */
async function makeArtifact(who: string, options: { versions?: number; kind?: string; copiedFromId?: string; openScope?: string; media?: boolean } = {}) {
  const count = options.versions ?? 1;
  const kind = options.kind ?? 'page';
  const id = randomUUID();
  made += 1;
  await prisma.artifact.create({
    data: {
      id,
      ownerId: people[who].id,
      makerBotId: 'bot-1',
      makerName: 'Scout',
      title: `Report ${made}`,
      kind,
      latestVersion: count,
      openScope: options.openScope ?? 'chat',
      copiedFromId: options.copiedFromId ?? null,
    },
  });
  for (let number = 1; number <= count; number++) {
    const ext = kind === 'markdown' ? 'md' : kind === 'svg' ? 'svg' : 'html';
    const fileKey = `artifacts/${id}/v${number}-aaaa/index.${ext}`;
    const body = kind === 'markdown' ? `# ${id} v${number}` : `<html><body>${id} v${number}</body></html>`;
    await fakeFiles.put(fileKey, body, 'text/html');
    const media = options.media && number === count ? [{ name: 'song.mp3', contentType: 'audio/mpeg', sizeBytes: 10, key: `artifacts/${id}/v${number}-aaaa/song.mp3` }] : [];
    if (media.length) await fakeFiles.put(media[0].key, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), 'audio/mpeg');
    await prisma.artifactVersion.create({ data: { artifactId: id, number, title: `Report ${made} v${number}`, fileKey, sizeBytes: body.length, media, askedById: people[who].id, askedByName: who } });
  }
  return { id, latest: count };
}

const request = (token: string, number: number | string, name: string, extra: Partial<{ cookies: string | null; fetchDest: string | null; range: string | null }> = {}) => ({
  token,
  number: String(number),
  name,
  cookies: extra.cookies ?? null,
  fetchDest: extra.fetchDest ?? 'iframe',
  range: extra.range ?? null,
});

/** The pass and the cookie out of an address the open route gave. */
function tokenOf(url: string): string {
  return /\/af\/([^/]+)\//.exec(url)?.[1] as string;
}

async function refused(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ArtifactError) return error.code;
    throw error;
  }
  return 'allowed';
}

run('the team Library (real database)', () => {
  beforeAll(async () => {
    process.env.NEXT_PUBLIC_API_URL = 'https://orbit.example.test';
    for (const who of ['owner', 'admin', 'editor', 'root', 'scopededitor', 'scopedmember', 'maker', 'member', 'second', 'outsider', 'worldonly', 'banned', 'otherowner']) await makeUser(who);
    await makeUser('guest', { isGuest: true });
    await makeUniverse('a', 'owner');
    await makeUniverse('b', 'otherowner');
    await join('a', 'admin', 'admin');
    await join('a', 'editor', 'editor');
    for (const who of ['maker', 'member', 'second', 'banned']) await join('a', who);
    await join('b', 'maker');
    // A custom role with Administrator, held in every world
    const administrator = await prisma.role.create({ data: { universeId: universes.a, key: 'root', name: 'Root', position: 50, permissions: flag('ADMINISTRATOR') } });
    await joinUniverse(prisma, { universeId: universes.a, userId: people.root.id, worlds: { allWorlds: true, worldIds: [] }, roles: [{ roleId: administrator.id, scope: { allWorlds: true, worldIds: [] } }] });
    // Someone let into one world without joining the Universe: a world_members row and nothing else
    const world = await prisma.world.create({ data: { universeId: universes.a, slug: `w-${tag}`, name: 'World' } });
    await prisma.worldMember.create({ data: { userId: people.worldonly.id, worldId: world.id, tags: ['member'] } });
    // Members limited to this one world: one with the Editor role there only, one with no role
    const editorRole = await prisma.role.findFirstOrThrow({ where: { universeId: universes.a, key: 'editor' } });
    await joinUniverse(prisma, { universeId: universes.a, userId: people.scopededitor.id, worlds: { allWorlds: false, worldIds: [world.id] }, roles: [{ roleId: editorRole.id, scope: { allWorlds: false, worldIds: [world.id] } }] });
    await joinUniverse(prisma, { universeId: universes.a, userId: people.scopedmember.id, worlds: { allWorlds: false, worldIds: [world.id] }, roles: [] });
  });

  afterAll(async () => {
    if (orbit === undefined) delete process.env.NEXT_PUBLIC_API_URL;
    else process.env.NEXT_PUBLIC_API_URL = orbit;
    if (retry === undefined) delete process.env.ARTIFACT_PASS_RETRY_SECONDS;
    else process.env.ARTIFACT_PASS_RETRY_SECONDS = retry;
    await prisma.universe.deleteMany({ where: { id: { in: Object.values(universes) } } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(people).map((person) => person.id) } } });
    await prisma.$disconnect();
  });

  describe('who is in a Library', () => {
    test('the owner and every member; Organize (shelves) for the owner, Admins and Editors of every world, and Administrators; Manage (withdraw, restore, delete) for the owner and Administrators only', async () => {
      const read = async (who: string) => libraryAccess(universes.a, people[who].id);
      expect(await read('owner')).toMatchObject({ owner: true, add: true, organize: true, manage: true });
      expect(await read('root')).toMatchObject({ owner: false, add: true, organize: true, manage: true });
      expect(await read('admin')).toMatchObject({ owner: false, add: true, organize: true, manage: false });
      expect(await read('editor')).toMatchObject({ owner: false, add: true, organize: true, manage: false });
      expect(await read('member')).toMatchObject({ owner: false, add: true, organize: false, manage: false });
    });

    test('an Editor of one world only is a member and nothing more: no Organize, no Manage', async () => {
      expect(await libraryAccess(universes.a, people.scopededitor.id)).toMatchObject({ add: true, organize: false, manage: false });
      expect(await libraryAccess(universes.a, people.scopedmember.id)).toMatchObject({ add: true, organize: false, manage: false });
    });

    test('not a guest, not someone outside, not someone who only joined a world, not another Universe', async () => {
      expect(await libraryAccess(universes.a, people.guest.id)).toBeNull();
      expect(await libraryAccess(universes.a, people.outsider.id)).toBeNull();
      expect(await libraryAccess(universes.a, people.worldonly.id)).toBeNull();
      expect(await libraryAccess(universes.a, people.otherowner.id)).toBeNull();
      expect(await libraryAccess(universes.a, null)).toBeNull();
      expect(await libraryAccess('no-such-universe', people.owner.id)).toBeNull();
    });

    test('any active ban from this Universe, from any of its worlds, or from everywhere takes it away; a lifted, an old and another Universe’s ban do not', async () => {
      const now = new Date();
      const ban = (data: Record<string, unknown>) => prisma.ban.create({ data: { userId: people.banned.id, isActive: true, ...data } });
      const world = await prisma.world.findFirstOrThrow({ where: { universeId: universes.a } });
      expect(await libraryAccess(universes.a, people.banned.id)).not.toBeNull();
      const lifted = await ban({ worldId: world.id, isActive: false });
      const old = await ban({ worldId: world.id, expiresAt: new Date(now.getTime() - 1000) });
      const elsewhere = await ban({ universeId: universes.b });
      const otherWorld = await prisma.world.create({ data: { universeId: universes.b, slug: `wb-${tag}`, name: 'Other world' } });
      const elsewhereWorld = await ban({ worldId: otherWorld.id });
      expect(await libraryAccess(universes.a, people.banned.id, now)).not.toBeNull();
      // The ban Orbit actually makes: from one world, with no Universe named
      const worldBan = await ban({ worldId: world.id });
      expect(await libraryAccess(universes.a, people.banned.id, now)).toBeNull();
      await prisma.ban.delete({ where: { id: worldBan.id } });
      const wholeUniverse = await ban({ universeId: universes.a });
      expect(await libraryAccess(universes.a, people.banned.id, now)).toBeNull();
      await prisma.ban.delete({ where: { id: wholeUniverse.id } });
      const everywhere = await ban({});
      expect(await libraryAccess(universes.a, people.banned.id, now)).toBeNull();
      await prisma.ban.delete({ where: { id: everywhere.id } });
      expect(await libraryAccess(universes.a, people.banned.id, now)).not.toBeNull();
      await prisma.ban.deleteMany({ where: { id: { in: [lifted.id, old.id, elsewhere.id, elsewhereWorld.id] } } });
    });
  });

  describe('add team copy', () => {
    test('copies ONE exact version into files of its own, credited to the person who added it; nothing else is carried', async () => {
      const source = await makeArtifact('maker', { versions: 3, media: true });
      await prisma.artifact.update({ where: { id: source.id }, data: { openScope: 'link', publishedVersion: 3 } });
      const added = await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 2 }, ctx());
      expect(added.item).toMatchObject({ universeId: universes.a, kind: 'page', makerName: 'Scout', addedByName: 'maker', latestVersion: 1, withdrawn: false });
      expect(added.version).toMatchObject({ number: 1, sourceVersion: 2, title: expect.stringContaining('v2') });
      expect(added.you).toMatchObject({ view: true, add: true, organize: false, copy: false, export: false, shareToAnotherTeam: false, brickTransfer: false });
      // One version of the copy, with its own file at its own key, holding the text of version 2
      const versions = await prisma.libraryItemVersion.findMany({ where: { itemId: added.item.id } });
      expect(versions).toHaveLength(1);
      expect(versions[0].fileKey).toMatch(new RegExp(`^library/${universes.a}/${added.item.id}/v1-[0-9a-f]{24}/index\\.html$`));
      expect(await fakeFiles.get(versions[0].fileKey)).toContain(`${source.id} v2`);
      // The source's own files are not reused as the copy's
      const sourceKeys = (await prisma.artifactVersion.findMany({ where: { artifactId: source.id } })).map((row) => row.fileKey);
      expect(sourceKeys).not.toContain(versions[0].fileKey);
      // How it is shared stays as it was, and the personal artifact is unchanged
      expect(await prisma.artifact.findUniqueOrThrow({ where: { id: source.id } })).toMatchObject({ openScope: 'link', publishedVersion: 3, latestVersion: 3 });
    });

    test('media of the version comes along under new keys', async () => {
      const source = await makeArtifact('maker', { media: true });
      const added = await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx());
      const row = await prisma.libraryItemVersion.findFirstOrThrow({ where: { itemId: added.item.id } });
      const media = row.media as { name: string; key: string }[];
      expect(media).toHaveLength(1);
      expect(media[0].key).toBe(row.fileKey.replace('index.html', 'song.mp3'));
      expect(store.files.has(media[0].key)).toBe(true);
    });

    test('only your own work: someone else’s artifact, a copy of someone else’s work, a guest, an outsider, a world-only member', async () => {
      const theirs = await makeArtifact('second');
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: theirs.id }, ctx()))).toBe('not_found');
      const copyOfTheirs = await makeArtifact('maker', { copiedFromId: theirs.id });
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: copyOfTheirs.id }, ctx()))).toBe('no_authority');
      // A copy of one's own work is fine
      const mine = await makeArtifact('maker');
      const copyOfMine = await makeArtifact('maker', { copiedFromId: mine.id });
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: copyOfMine.id }, ctx()))).toBe('allowed');
      // A copy whose origin is gone cannot be shown to be theirs
      const orphan = await makeArtifact('maker', { copiedFromId: randomUUID() });
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: orphan.id }, ctx()))).toBe('no_authority');
      const own = await makeArtifact('outsider');
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('outsider'), artifactId: own.id }, ctx()))).toBe('not_found');
      const worldOwn = await makeArtifact('worldonly');
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('worldonly'), artifactId: worldOwn.id }, ctx()))).toBe('not_found');
      expect(await refused(addTeamCopy({ universeId: universes.a, person: { signedIn: false }, artifactId: own.id }, ctx()))).toBe('sign_in_required');
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('guest'), artifactId: own.id }, ctx()))).toBe('sign_in_required');
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: (await makeArtifact('maker')).id, version: 9 }, ctx()))).toBe('version_not_found');
    });

    test('a second add of the same artifact is told where the team copy is', async () => {
      const source = await makeArtifact('maker');
      const first = await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx());
      try {
        await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx());
        throw new Error('should have been refused');
      } catch (error) {
        expect(error).toMatchObject({ code: 'already_in_library', status: 409, extra: { itemId: first.item.id } });
      }
    });

    test('putting it on a shelf as it is added needs Organize; an organizer may', async () => {
      const shelf = (await createShelf({ universeId: universes.a, person: personOf('editor'), name: `On add ${tag}` }, ctx())).shelf;
      const mine = await makeArtifact('maker');
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: mine.id, shelfId: shelf.id }, ctx()))).toBe('organize_required');
      const own = await makeArtifact('editor');
      const added = await addTeamCopy({ universeId: universes.a, person: personOf('editor'), artifactId: own.id, shelfId: shelf.id }, ctx());
      expect(added.item.shelfIds).toEqual([shelf.id]);
      // A shelf of another Universe is not there
      const other = (await createShelf({ universeId: universes.b, person: personOf('otherowner'), name: `Other ${tag}` }, ctx())).shelf;
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('owner'), artifactId: (await makeArtifact('owner')).id, shelfId: other.id }, ctx()))).toBe('shelf_not_found');
    });

    test('a failed write leaves no file behind', async () => {
      const source = await makeArtifact('maker');
      const before = store.files.size;
      const original = prisma.libraryItem.create;
      (prisma.libraryItem as { create: unknown }).create = jest.fn().mockRejectedValue(new Error('the database is down'));
      try {
        await expect(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).rejects.toThrow('the database is down');
      } finally {
        (prisma.libraryItem as { create: unknown }).create = original;
      }
      expect(store.files.size).toBe(before);
    });
  });

  describe('members only, on every way in', () => {
    let itemId = '';
    let sourceId = '';
    beforeAll(async () => {
      const source = await makeArtifact('maker', { versions: 2, media: true });
      sourceId = source.id;
      itemId = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item.id;
    });

    test('every member opens it, reads its history, lists it, searches it and has a Brick read it', async () => {
      for (const who of ['maker', 'member', 'second', 'editor', 'admin', 'owner']) {
        const opened = await openTeamCopy(itemId, personOf(who), null, ctx());
        expect(opened.version.number).toBe(1);
        expect(opened.version.url).toMatch(/^https:\/\/orbit\.example\.test\/af\/[A-Za-z0-9_-]{43}\/1\/index\.html$/);
        expect((await listTeamCopyVersions(itemId, personOf(who), ctx())).versions).toHaveLength(1);
        expect((await listTeamLibrary({ universeId: universes.a, person: personOf(who), query: 'Report' }, ctx())).items.map((item) => item.id)).toContain(itemId);
        expect((await readTeamCopyForBrick({ itemId, person: personOf(who) }, ctx())).teamContent).toBe(true);
      }
    });

    test('nobody else, by any way in: outside, a world-only member, a guest, a sign-out, another Universe’s owner', async () => {
      for (const person of [personOf('outsider'), personOf('worldonly'), personOf('guest'), personOf('otherowner'), { signedIn: false }]) {
        expect(await refused(openTeamCopy(itemId, person, null, ctx()))).toBe('not_found');
        expect(await refused(listTeamCopyVersions(itemId, person, ctx()))).toBe('not_found');
        expect(await refused(listTeamLibrary({ universeId: universes.a, person, query: 'Report' }, ctx()))).toBe('not_found');
        expect(await refused(listTeamLibrary({ universeId: universes.a, person }, ctx()))).toBe('not_found');
        expect(await refused(readTeamCopyForBrick({ itemId, person }, ctx()))).toBe('not_found');
        expect(await refused(listShelves(universes.a, person, ctx()))).toBe('not_found');
        expect(await refused(updateTeamCopy({ itemId, person }, ctx()))).toBe('not_found');
        expect(await refused(withdrawTeamCopy(itemId, person, ctx()))).toBe('not_found');
        expect(await refused(deleteTeamCopy(itemId, person, ctx()))).toBe('not_found');
      }
    });

    test('the page and its media are served to the pass of a member, and to no other browser than the one that opened it', async () => {
      process.env.ARTIFACT_PASS_RETRY_SECONDS = '0';
      const opened = await openTeamCopy(itemId, personOf('member'), null, ctx());
      const token = tokenOf(opened.version.url as string);
      // Nothing beside the page before the page
      expect(await refused(serveLibraryFile(request(token, 1, 'song.mp3'), ctx()))).toBe('not_found');
      // A tab opened on the address as a page is turned away
      expect(await refused(serveLibraryFile(request(token, 1, 'index.html', { fetchDest: 'document' }), ctx()))).toBe('frame_only');
      const page = await serveLibraryFile(request(token, 1, 'index.html'), ctx());
      expect(page.status).toBe(200);
      expect(page.headers['Content-Security-Policy']).toContain('sandbox');
      expect(page.headers['Cache-Control']).toBe('private, no-store');
      const cookie = /^(af_[^=]+=[^;]+)/.exec(page.headers['Set-Cookie'])?.[1] as string;
      expect(cookie).toBeTruthy();
      expect(page.headers['Set-Cookie']).toContain(`Path=/af/${token}/`);
      // The same address from another browser (no cookie) opens nothing; the same browser does
      expect(await refused(serveLibraryFile(request(token, 1, 'index.html'), ctx()))).toBe('opened_elsewhere');
      expect((await serveLibraryFile(request(token, 1, 'index.html', { cookies: cookie }), ctx())).status).toBe(200);
      // The media, now, and only as bytes asked for; never kept by a cache
      const song = await serveLibraryFile(request(token, 1, 'song.mp3', { range: 'bytes=2-4' }), ctx());
      expect(song.status).toBe(206);
      expect(song.headers['Cache-Control']).toBe('private, no-store');
      expect(song.headers['Content-Range']).toBe('bytes 2-4/10');
      expect(await refused(serveLibraryFile(request(token, 1, 'other.mp3'), ctx()))).toBe('not_found');
      expect(await refused(serveLibraryFile(request(token, 2, 'index.html'), ctx()))).toBe('not_found');
      expect(await refused(serveLibraryFile(request('x'.repeat(43), 1, 'index.html'), ctx()))).toBe('not_found');
      expect(await refused(serveLibraryFile(request('short', 1, 'index.html'), ctx()))).toBe('not_found');
    });

    test('an address that ran out opens nothing', async () => {
      const opened = await openTeamCopy(itemId, personOf('member'), null, ctx());
      const token = tokenOf(opened.version.url as string);
      const later = { files: fakeFiles, now: new Date(Date.now() + 13 * 60 * 60_000) };
      expect(await refused(serveLibraryFile(request(token, 1, 'index.html'), later))).toBe('not_found');
    });

    test('a pass made for one member opens nothing in another Universe, and no one else’s pass opens another member’s item', async () => {
      // The owner of B holds a pass for something of B; it opens only B's own item
      const theirs = await makeArtifact('otherowner');
      const itemB = (await addTeamCopy({ universeId: universes.b, person: personOf('otherowner'), artifactId: theirs.id }, ctx())).item;
      expect(await refused(openTeamCopy(itemB.id, personOf('member'), null, ctx()))).toBe('not_found');
      expect(await refused(openTeamCopy(itemB.id, personOf('owner'), null, ctx()))).toBe('not_found');
      const passB = tokenOf((await openTeamCopy(itemB.id, personOf('otherowner'), null, ctx())).version.url as string);
      expect((await serveLibraryFile(request(passB, 1, 'index.html'), ctx())).status).toBe(200);
      // Asking for this Universe's item number through B's pass finds nothing there
      expect(await refused(serveLibraryFile(request(passB, 2, 'index.html'), ctx()))).toBe('not_found');
    });

    test('the personal artifact can change or go; the team copy stays as it was', async () => {
      const source = await makeArtifact('second', { versions: 2 });
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('second'), artifactId: source.id, version: 1 }, ctx())).item;
      await prisma.artifactVersion.create({ data: { artifactId: source.id, number: 3, title: 'New', fileKey: `artifacts/${source.id}/v3-aaaa/index.html`, sizeBytes: 3, askedByName: 'second' } });
      await prisma.artifact.update({ where: { id: source.id }, data: { latestVersion: 3, openScope: 'me' } });
      const kept = await readTeamCopyForBrick({ itemId: item.id, person: personOf('member') }, ctx());
      expect(kept.content).toContain(`${source.id} v1`);
      await prisma.artifact.delete({ where: { id: source.id } });
      expect((await openTeamCopy(item.id, personOf('member'), null, ctx())).version.number).toBe(1);
      expect((await readTeamCopyForBrick({ itemId: item.id, person: personOf('member') }, ctx())).content).toContain(`${source.id} v1`);
    });

    test('the original of a "Just you" artifact can still be added by its owner, and stays "Just you"', async () => {
      const source = await makeArtifact('second', { openScope: 'me' });
      const added = await addTeamCopy({ universeId: universes.a, person: personOf('second'), artifactId: source.id }, ctx());
      expect(added.item.id).toBeTruthy();
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id: source.id } })).openScope).toBe('me');
    });

    test('documents are drawn from their text and have no address at all', async () => {
      const source = await makeArtifact('maker', { kind: 'markdown' });
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      const opened = await openTeamCopy(item.id, personOf('member'), null, ctx());
      expect(opened.version).toMatchObject({ url: null, content: `# ${source.id} v1` });
      const passes = await prisma.libraryPass.count({ where: { itemId: item.id } });
      expect(passes).toBe(0);
      expect(sourceId).toBeTruthy();
    });
  });

  describe('a member who is removed or banned loses it at once', () => {
    test('removed mid-session: the address they held, a new open, a list, a search and their Brick all stop', async () => {
      await makeUser(`leaver${tag}`);
      const who = `leaver${tag}`;
      await join('a', who);
      const source = await makeArtifact('maker', { media: true });
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      const opened = await openTeamCopy(item.id, personOf(who), null, ctx());
      const token = tokenOf(opened.version.url as string);
      const page = await serveLibraryFile(request(token, 1, 'index.html'), ctx());
      const cookie = /^(af_[^=]+=[^;]+)/.exec(page.headers['Set-Cookie'])?.[1] as string;
      expect((await serveLibraryFile(request(token, 1, 'song.mp3'), ctx())).status).toBe(200);

      await leaveUniverse(prisma, universes.a, people[who].id);

      // The same address, with the very cookie the browser holds: the page, its media and a seek all say the same plain thing
      expect(await refused(serveLibraryFile(request(token, 1, 'index.html', { cookies: cookie }), ctx()))).toBe('not_found');
      expect(await refused(serveLibraryFile(request(token, 1, 'song.mp3'), ctx()))).toBe('not_found');
      expect(await refused(serveLibraryFile(request(token, 1, 'song.mp3', { range: 'bytes=0-1' }), ctx()))).toBe('not_found');
      expect(await refused(openTeamCopy(item.id, personOf(who), null, ctx()))).toBe('not_found');
      expect(await refused(listTeamLibrary({ universeId: universes.a, person: personOf(who) }, ctx()))).toBe('not_found');
      expect(await refused(listTeamLibrary({ universeId: universes.a, person: personOf(who), query: 'Report' }, ctx()))).toBe('not_found');
      expect(await refused(listTeamCopyVersions(item.id, personOf(who), ctx()))).toBe('not_found');
      expect(await refused(readTeamCopyForBrick({ itemId: item.id, person: personOf(who) }, ctx()))).toBe('not_found');
      // And the team still has it
      expect((await openTeamCopy(item.id, personOf('member'), null, ctx())).item.id).toBe(item.id);
    });

    test('the same through servePassFile, the address everyone reaches', async () => {
      await makeUser(`gone${tag}`);
      const who = `gone${tag}`;
      await join('a', who);
      const source = await makeArtifact('maker');
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      const token = tokenOf((await openTeamCopy(item.id, personOf(who), null, ctx())).version.url as string);
      expect((await servePassFile(request(token, 1, 'index.html'), ctx())).status).toBe(200);
      await leaveUniverse(prisma, universes.a, people[who].id);
      expect(await refused(servePassFile(request(token, 1, 'index.html'), ctx()))).toBe('not_found');
    });

    test('banned from the Universe: out at once, back when the ban is lifted', async () => {
      const source = await makeArtifact('maker');
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      const token = tokenOf((await openTeamCopy(item.id, personOf('banned'), null, ctx())).version.url as string);
      expect((await serveLibraryFile(request(token, 1, 'index.html'), ctx())).status).toBe(200);
      const ban = await prisma.ban.create({ data: { userId: people.banned.id, universeId: universes.a, isActive: true } });
      expect(await refused(serveLibraryFile(request(token, 1, 'index.html'), ctx()))).toBe('not_found');
      expect(await refused(openTeamCopy(item.id, personOf('banned'), null, ctx()))).toBe('not_found');
      expect(await refused(readTeamCopyForBrick({ itemId: item.id, person: personOf('banned') }, ctx()))).toBe('not_found');
      await prisma.ban.update({ where: { id: ban.id }, data: { isActive: false } });
      expect((await openTeamCopy(item.id, personOf('banned'), null, ctx())).item.id).toBe(item.id);
      await prisma.ban.delete({ where: { id: ban.id } });
    });

    test('a member who becomes world-only (their Universe membership ends but a world row stays) sees nothing', async () => {
      await makeUser(`half${tag}`);
      const who = `half${tag}`;
      await join('a', who);
      // Joining the Universe keeps a world_members row for them in each world (lib/roles.ts)
      expect(await prisma.worldMember.count({ where: { userId: people[who].id } })).toBeGreaterThan(0);
      const source = await makeArtifact('maker');
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      expect((await openTeamCopy(item.id, personOf(who), null, ctx())).item.id).toBe(item.id);
      await prisma.universeMember.deleteMany({ where: { universeId: universes.a, userId: people[who].id } });
      expect(await refused(openTeamCopy(item.id, personOf(who), null, ctx()))).toBe('not_found');
    });
  });

  describe('an Editor of one world', () => {
    test('is a member of the Library and nothing more: no shelves, no withdraw, no delete', async () => {
      const source = await makeArtifact('maker');
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      const who = personOf('scopededitor');
      expect((await openTeamCopy(item.id, who, null, ctx())).item.id).toBe(item.id);
      const shelf = (await createShelf({ universeId: universes.a, person: personOf('admin'), name: `Scoped ${tag}` }, ctx())).shelf;
      expect(await refused(createShelf({ universeId: universes.a, person: who, name: 'Nope' }, ctx()))).toBe('organize_required');
      expect(await refused(renameShelf({ shelfId: shelf.id, person: who, name: 'x' }, ctx()))).toBe('organize_required');
      expect(await refused(deleteShelf({ shelfId: shelf.id, person: who }, ctx()))).toBe('organize_required');
      expect(await refused(placeOnShelf({ shelfId: shelf.id, itemId: item.id, person: who }, ctx()))).toBe('organize_required');
      expect(await refused(removeFromShelf({ shelfId: shelf.id, itemId: item.id, person: who }, ctx()))).toBe('organize_required');
      expect(await refused(reorderShelf({ shelfId: shelf.id, itemIds: [], person: who }, ctx()))).toBe('organize_required');
      expect(await refused(withdrawTeamCopy(item.id, who, ctx()))).toBe('manage_required');
      expect(await refused(restoreTeamCopy(item.id, who, ctx()))).toBe('manage_required');
      expect(await refused(deleteTeamCopy(item.id, who, ctx()))).toBe('manage_required');
      const own = await makeArtifact('scopededitor');
      expect(await refused(addTeamCopy({ universeId: universes.a, person: who, artifactId: own.id, shelfId: shelf.id }, ctx()))).toBe('organize_required');
      expect(await refused(addTeamCopy({ universeId: universes.a, person: who, artifactId: own.id }, ctx()))).toBe('allowed');
    });
  });

  describe('a member banned from a world', () => {
    test('loses the Library on every way in at once, and has it back when the ban is lifted or runs out', async () => {
      const world = await prisma.world.findFirstOrThrow({ where: { universeId: universes.a } });
      const source = await makeArtifact('maker', { media: true });
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      const who = personOf('scopedmember');
      // The one world they belong to, as /api/ban and the world safety page make it: a world and nobody's Universe
      const open = await openTeamCopy(item.id, who, null, ctx());
      const token = tokenOf(open.version.url as string);
      const page = await serveLibraryFile(request(token, 1, 'index.html'), ctx());
      const cookie = /^(af_[^=]+=[^;]+)/.exec(page.headers['Set-Cookie'])?.[1] as string;
      const ban = await prisma.ban.create({ data: { userId: people.scopedmember.id, worldId: world.id, isActive: true } });
      expect(await prisma.universeMember.count({ where: { universeId: universes.a, userId: people.scopedmember.id } })).toBe(1);

      expect(await refused(openTeamCopy(item.id, who, null, ctx()))).toBe('not_found');
      expect(await refused(listTeamLibrary({ universeId: universes.a, person: who }, ctx()))).toBe('not_found');
      expect(await refused(listTeamLibrary({ universeId: universes.a, person: who, query: 'Report' }, ctx()))).toBe('not_found');
      expect(await refused(listTeamCopyVersions(item.id, who, ctx()))).toBe('not_found');
      expect(await refused(readTeamCopyForBrick({ itemId: item.id, person: who }, ctx()))).toBe('not_found');
      expect(await refused(listShelves(universes.a, who, ctx()))).toBe('not_found');
      expect(await refused(serveLibraryFile(request(token, 1, 'index.html', { cookies: cookie }), ctx()))).toBe('not_found');
      expect(await refused(serveLibraryFile(request(token, 1, 'song.mp3'), ctx()))).toBe('not_found');
      expect(await refused(servePassFile(request(token, 1, 'song.mp3'), ctx()))).toBe('not_found');
      expect(await refused(addTeamCopy({ universeId: universes.a, person: who, artifactId: (await makeArtifact('scopedmember')).id }, ctx()))).toBe('not_found');

      // Lifted: back, with the very address they held
      await prisma.ban.update({ where: { id: ban.id }, data: { isActive: false, liftedAt: new Date() } });
      expect((await serveLibraryFile(request(token, 1, 'index.html', { cookies: cookie }), ctx())).status).toBe(200);
      expect((await openTeamCopy(item.id, who, null, ctx())).item.id).toBe(item.id);
      // Banned again for a while, then it runs out
      await prisma.ban.update({ where: { id: ban.id }, data: { isActive: true, liftedAt: null, expiresAt: new Date(Date.now() + 60_000) } });
      expect(await refused(openTeamCopy(item.id, who, null, ctx()))).toBe('not_found');
      const later = { files: fakeFiles, now: new Date(Date.now() + 120_000) };
      expect((await openTeamCopy(item.id, who, null, later)).item.id).toBe(item.id);
      await prisma.ban.delete({ where: { id: ban.id } });
    });

    test('a ban from a world of another Universe does not reach this Library', async () => {
      const otherWorld = await prisma.world.findFirstOrThrow({ where: { universeId: universes.b } });
      const ban = await prisma.ban.create({ data: { userId: people.member.id, worldId: otherWorld.id, isActive: true } });
      expect(await libraryAccess(universes.a, people.member.id)).not.toBeNull();
      await prisma.ban.delete({ where: { id: ban.id } });
    });
  });

  describe('when the maker leaves', () => {
    test('the team copy stays with its credit; their personal artifacts stay theirs; nobody else can update it', async () => {
      await makeUser(`maker2${tag}`);
      const who = `maker2${tag}`;
      await join('a', who);
      const source = await makeArtifact(who, { versions: 2 });
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf(who), artifactId: source.id }, ctx())).item;
      await leaveUniverse(prisma, universes.a, people[who].id);
      const opened = await openTeamCopy(item.id, personOf('member'), null, ctx());
      expect(opened.item).toMatchObject({ addedByName: who, makerName: 'Scout' });
      expect(await prisma.artifact.count({ where: { id: source.id } })).toBe(1);
      // They cannot update it any more (they are out), and nobody else can in their place
      expect(await refused(updateTeamCopy({ itemId: item.id, person: personOf(who) }, ctx()))).toBe('not_found');
      expect(await refused(updateTeamCopy({ itemId: item.id, person: personOf('owner') }, ctx()))).toBe('maker_only');
    });

    test('and when their account is deleted: the team copy stays, the credit keeps their name', async () => {
      await makeUser(`maker3${tag}`);
      const who = `maker3${tag}`;
      await join('a', who);
      const source = await makeArtifact(who);
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf(who), artifactId: source.id }, ctx())).item;
      await prisma.user.delete({ where: { id: people[who].id } });
      const row = await prisma.libraryItem.findUniqueOrThrow({ where: { id: item.id } });
      expect(row).toMatchObject({ addedById: null, addedByName: who });
      expect((await openTeamCopy(item.id, personOf('member'), null, ctx())).item.addedByName).toBe(who);
    });
  });

  describe('update team copy', () => {
    test('a new version from a version the maker picks; members see it by default and the history keeps the first', async () => {
      const source = await makeArtifact('maker', { versions: 3 });
      const added = await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 1 }, ctx());
      // Not automatic: the original moved on, the team copy did not
      expect((await openTeamCopy(added.item.id, personOf('member'), null, ctx())).version).toMatchObject({ number: 1, sourceVersion: 1 });
      const updated = await updateTeamCopy({ itemId: added.item.id, person: personOf('maker'), version: 2 }, ctx());
      expect(updated.item.latestVersion).toBe(2);
      expect(updated.version).toMatchObject({ number: 2, sourceVersion: 2, summary: 'Updated from version 2' });
      const opened = await openTeamCopy(added.item.id, personOf('member'), null, ctx());
      expect(opened.version.number).toBe(2);
      expect((await listTeamCopyVersions(added.item.id, personOf('member'), ctx())).versions.map((version) => version.number)).toEqual([2, 1]);
      expect((await openTeamCopy(added.item.id, personOf('member'), 1, ctx())).version.number).toBe(1);
      const files = (await prisma.libraryItemVersion.findMany({ where: { itemId: added.item.id } })).map((row) => row.fileKey);
      expect(new Set(files).size).toBe(2);
      // The same version again is not a new version
      expect(await refused(updateTeamCopy({ itemId: added.item.id, person: personOf('maker'), version: 2 }, ctx()))).toBe('already_current');
      // Latest when left out
      expect((await updateTeamCopy({ itemId: added.item.id, person: personOf('maker') }, ctx())).version.sourceVersion).toBe(3);
    });

    test('only the person who gave it, from their own artifact; not an organizer, not another member', async () => {
      const source = await makeArtifact('maker', { versions: 2 });
      const added = await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 1 }, ctx());
      for (const who of ['member', 'editor', 'admin', 'owner']) {
        expect(await refused(updateTeamCopy({ itemId: added.item.id, person: personOf(who) }, ctx()))).toBe('maker_only');
      }
      await prisma.artifact.delete({ where: { id: source.id } });
      expect(await refused(updateTeamCopy({ itemId: added.item.id, person: personOf('maker') }, ctx()))).toBe('original_gone');
      // The old text is still there for the team
      expect((await openTeamCopy(added.item.id, personOf('member'), null, ctx())).version.number).toBe(1);
    });

    test('two updates at the same moment: one lands, the other is told to look again, and no file is left behind', async () => {
      const source = await makeArtifact('maker', { versions: 3 });
      const added = await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 1 }, ctx());
      const before = store.files.size;
      const results = await Promise.allSettled([
        updateTeamCopy({ itemId: added.item.id, person: personOf('maker'), version: 2 }, ctx()),
        updateTeamCopy({ itemId: added.item.id, person: personOf('maker'), version: 3 }, ctx()),
      ]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
      expect(store.files.size).toBe(before + 1);
      expect((await prisma.libraryItem.findUniqueOrThrow({ where: { id: added.item.id } })).latestVersion).toBe(2);
    });
  });

  describe('shelves, and withdrawing access as a separate action', () => {
    test('every Library has Start here; only organizers make, rename, order and remove collections', async () => {
      const first = await listShelves(universes.a, personOf('member'), ctx());
      expect(first.shelves[0]).toMatchObject({ kind: 'start_here', name: 'Start here' });
      expect(first.shelves.filter((shelf) => shelf.kind === 'start_here')).toHaveLength(1);
      expect(first.you.organize).toBe(false);
      expect(await refused(createShelf({ universeId: universes.a, person: personOf('member'), name: 'Mine' }, ctx()))).toBe('organize_required');
      const made = (await createShelf({ universeId: universes.a, person: personOf('editor'), name: `  Onboarding ${tag}  ` }, ctx())).shelf;
      expect(made).toMatchObject({ name: `Onboarding ${tag}`, kind: 'collection', itemCount: 0 });
      expect(await refused(createShelf({ universeId: universes.a, person: personOf('editor'), name: `onboarding ${tag}` }, ctx()))).toBe('shelf_name_taken');
      expect(await refused(createShelf({ universeId: universes.a, person: personOf('editor'), name: 'start HERE' }, ctx()))).toBe('shelf_name_taken');
      expect(await refused(createShelf({ universeId: universes.a, person: personOf('editor'), name: '   ' }, ctx()))).toBe('shelf_name_required');
      expect((await renameShelf({ shelfId: made.id, person: personOf('admin'), name: `Welcome ${tag}` }, ctx())).shelf.name).toBe(`Welcome ${tag}`);
      expect(await refused(renameShelf({ shelfId: made.id, person: personOf('member'), name: 'x' }, ctx()))).toBe('organize_required');
      expect(await refused(renameShelf({ shelfId: first.shelves[0].id, person: personOf('admin'), name: 'x' }, ctx()))).toBe('shelf_fixed');
      expect(await refused(deleteShelf({ shelfId: first.shelves[0].id, person: personOf('admin') }, ctx()))).toBe('shelf_fixed');
      // A shelf of another Universe is "not there" to someone who is only in this one
      const other = (await createShelf({ universeId: universes.b, person: personOf('otherowner'), name: `B ${tag}` }, ctx())).shelf;
      expect(await refused(renameShelf({ shelfId: other.id, person: personOf('admin'), name: 'x' }, ctx()))).toBe('shelf_not_found');
      expect(await refused(deleteShelf({ shelfId: other.id, person: personOf('admin') }, ctx()))).toBe('shelf_not_found');
    });

    test('taking a copy off a shelf, or removing the collection, never changes who may open it; withdrawing does, and is its own action', async () => {
      const shelf = (await createShelf({ universeId: universes.a, person: personOf('admin'), name: `Keep ${tag}` }, ctx())).shelf;
      const source = await makeArtifact('maker');
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      expect(await refused(placeOnShelf({ shelfId: shelf.id, itemId: item.id, person: personOf('member') }, ctx()))).toBe('organize_required');
      await placeOnShelf({ shelfId: shelf.id, itemId: item.id, person: personOf('editor') }, ctx());
      await placeOnShelf({ shelfId: shelf.id, itemId: item.id, person: personOf('editor') }, ctx());
      expect((await listTeamLibrary({ universeId: universes.a, person: personOf('member'), shelfId: shelf.id }, ctx())).items.map((row) => row.id)).toEqual([item.id]);
      const token = tokenOf((await openTeamCopy(item.id, personOf('member'), null, ctx())).version.url as string);

      await removeFromShelf({ shelfId: shelf.id, itemId: item.id, person: personOf('editor') }, ctx());
      expect((await listTeamLibrary({ universeId: universes.a, person: personOf('member'), shelfId: shelf.id }, ctx())).items).toEqual([]);
      expect((await openTeamCopy(item.id, personOf('member'), null, ctx())).item.id).toBe(item.id);
      expect((await serveLibraryFile(request(token, 1, 'index.html'), ctx())).status).toBe(200);
      await placeOnShelf({ shelfId: shelf.id, itemId: item.id, person: personOf('editor') }, ctx());
      await deleteShelf({ shelfId: shelf.id, person: personOf('editor') }, ctx());
      expect((await openTeamCopy(item.id, personOf('member'), null, ctx())).item.shelfIds).toEqual([]);

      // Withdrawing: its own action, organizers only
      for (const who of ['member', 'maker', 'editor', 'admin', 'scopededitor']) {
        expect(await refused(withdrawTeamCopy(item.id, personOf(who), ctx()))).toBe('manage_required');
      }
      const held = tokenOf((await openTeamCopy(item.id, personOf('second'), null, ctx())).version.url as string);
      expect((await withdrawTeamCopy(item.id, personOf('owner'), ctx())).item.withdrawn).toBe(true);
      expect(await refused(openTeamCopy(item.id, personOf('member'), null, ctx()))).toBe('not_found');
      expect(await refused(openTeamCopy(item.id, personOf('owner'), null, ctx()))).toBe('not_found');
      expect(await refused(readTeamCopyForBrick({ itemId: item.id, person: personOf('member') }, ctx()))).toBe('not_found');
      expect(await refused(listTeamCopyVersions(item.id, personOf('member'), ctx()))).toBe('not_found');
      expect(await refused(serveLibraryFile(request(held, 1, 'index.html'), ctx()))).toBe('not_found');
      expect(await refused(serveLibraryFile(request(token, 1, 'index.html'), ctx()))).toBe('not_found');
      expect(await refused(updateTeamCopy({ itemId: item.id, person: personOf('maker') }, ctx()))).toBe('not_found');
      // Out of every list but an organizer's, who can bring it back
      expect((await listTeamLibrary({ universeId: universes.a, person: personOf('member') }, ctx())).items.map((row) => row.id)).not.toContain(item.id);
      expect((await listTeamLibrary({ universeId: universes.a, person: personOf('member'), includeWithdrawn: true }, ctx())).items.map((row) => row.id)).not.toContain(item.id);
      // An organizer (placement only) does not see what was withdrawn; the owner and Administrators do, and can bring it back
      expect((await listTeamLibrary({ universeId: universes.a, person: personOf('editor'), includeWithdrawn: true }, ctx())).items.map((row) => row.id)).not.toContain(item.id);
      expect((await listTeamLibrary({ universeId: universes.a, person: personOf('root'), includeWithdrawn: true }, ctx())).items.find((row) => row.id === item.id)?.withdrawn).toBe(true);
      for (const who of ['member', 'editor', 'admin']) expect(await refused(restoreTeamCopy(item.id, personOf(who), ctx()))).toBe('manage_required');
      await restoreTeamCopy(item.id, personOf('root'), ctx());
      expect((await openTeamCopy(item.id, personOf('member'), null, ctx())).item.withdrawn).toBe(false);
    });

    test('a copy of another Universe cannot be put on this Universe’s shelf', async () => {
      const shelf = (await createShelf({ universeId: universes.a, person: personOf('admin'), name: `Own ${tag}` }, ctx())).shelf;
      const theirs = await makeArtifact('otherowner');
      const itemB = (await addTeamCopy({ universeId: universes.b, person: personOf('otherowner'), artifactId: theirs.id }, ctx())).item;
      expect(await refused(placeOnShelf({ shelfId: shelf.id, itemId: itemB.id, person: personOf('admin') }, ctx()))).toBe('not_found');
    });

    test('order, and the count of what can be opened', async () => {
      const shelf = (await createShelf({ universeId: universes.a, person: personOf('admin'), name: `Order ${tag}` }, ctx())).shelf;
      const ids: string[] = [];
      for (let n = 0; n < 3; n++) {
        const source = await makeArtifact('maker');
        const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
        await placeOnShelf({ shelfId: shelf.id, itemId: item.id, person: personOf('admin') }, ctx());
        ids.push(item.id);
      }
      const read = async () => (await listTeamLibrary({ universeId: universes.a, person: personOf('member'), shelfId: shelf.id }, ctx())).items.map((row) => row.id);
      expect(await read()).toEqual(ids);
      await reorderShelf({ shelfId: shelf.id, itemIds: [ids[2], ids[0], ids[1]], person: personOf('admin') }, ctx());
      expect(await read()).toEqual([ids[2], ids[0], ids[1]]);
      expect(await refused(reorderShelf({ shelfId: shelf.id, itemIds: [ids[0], ids[1]], person: personOf('admin') }, ctx()))).toBe('shelf_changed');
      expect(await refused(reorderShelf({ shelfId: shelf.id, itemIds: [ids[0], ids[0], ids[1]], person: personOf('admin') }, ctx()))).toBe('shelf_changed');
      expect(await refused(reorderShelf({ shelfId: shelf.id, itemIds: [ids[2], ids[0], ids[1]], person: personOf('member') }, ctx()))).toBe('organize_required');
      expect((await listShelves(universes.a, personOf('member'), ctx())).shelves.find((row) => row.id === shelf.id)?.itemCount).toBe(3);
      await withdrawTeamCopy(ids[0], personOf('root'), ctx());
      expect((await listShelves(universes.a, personOf('member'), ctx())).shelves.find((row) => row.id === shelf.id)?.itemCount).toBe(2);
      expect(await read()).toEqual([ids[2], ids[1]]);
    });
  });

  describe('two Universes sharing one maker', () => {
    test('each has its own independent copy; withdrawing or deleting one never reaches the other', async () => {
      const source = await makeArtifact('maker', { media: true });
      const inA = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      const inB = (await addTeamCopy({ universeId: universes.b, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      expect(inA.id).not.toBe(inB.id);
      const keys = async (id: string) => (await prisma.libraryItemVersion.findMany({ where: { itemId: id } })).map((row) => row.fileKey);
      expect(await keys(inA.id)).not.toEqual(await keys(inB.id));
      // A member of A only
      expect(await refused(openTeamCopy(inB.id, personOf('member'), null, ctx()))).toBe('not_found');
      expect(await refused(openTeamCopy(inA.id, personOf('otherowner'), null, ctx()))).toBe('not_found');
      // The same maker, in both
      expect((await openTeamCopy(inA.id, personOf('maker'), null, ctx())).item.universeId).toBe(universes.a);
      expect((await openTeamCopy(inB.id, personOf('maker'), null, ctx())).item.universeId).toBe(universes.b);
      // The maker leaves A: still in B
      await leaveUniverse(prisma, universes.a, people.maker.id);
      expect(await refused(openTeamCopy(inA.id, personOf('maker'), null, ctx()))).toBe('not_found');
      expect((await openTeamCopy(inB.id, personOf('maker'), null, ctx())).item.id).toBe(inB.id);
      await join('a', 'maker');
      // Withdraw in A: B opens as before
      await withdrawTeamCopy(inA.id, personOf('owner'), ctx());
      expect((await openTeamCopy(inB.id, personOf('otherowner'), null, ctx())).item.id).toBe(inB.id);
      // Delete in A: A's files go, B's stay
      await deleteTeamCopy(inA.id, personOf('owner'), ctx());
      for (const key of await keys(inB.id)) expect(store.files.has(key)).toBe(true);
      expect(await prisma.libraryItem.count({ where: { id: inA.id } })).toBe(0);
      expect((await readTeamCopyForBrick({ itemId: inB.id, person: personOf('otherowner') }, ctx())).content).toContain(source.id);
      // The personal artifact is untouched
      expect(await prisma.artifact.count({ where: { id: source.id } })).toBe(1);
    });

    test('deleting a team copy removes its files and media; the files of other copies stay', async () => {
      const source = await makeArtifact('maker', { versions: 1, media: true });
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      const own = await prisma.libraryItemVersion.findMany({ where: { itemId: item.id } });
      const ownKeys = own.flatMap((row) => [row.fileKey, ...(row.media as { key: string }[]).map((file) => file.key)]);
      expect(ownKeys).toHaveLength(2);
      for (const who of ['member', 'editor', 'admin', 'scopededitor']) expect(await refused(deleteTeamCopy(item.id, personOf(who), ctx()))).toBe('manage_required');
      expect(await prisma.libraryItem.count({ where: { id: item.id } })).toBe(1);
      await deleteTeamCopy(item.id, personOf('root'), ctx());
      for (const key of ownKeys) expect(store.files.has(key)).toBe(false);
      for (const key of (await prisma.artifactVersion.findMany({ where: { artifactId: source.id } })).map((row) => row.fileKey)) expect(store.files.has(key)).toBe(true);
    });
  });

  describe('when a Universe is deleted', () => {
    test('its team copies go with it, and so do their files', async () => {
      await makeUser(`solo${tag}`);
      const who = `solo${tag}`;
      const universeId = await makeUniverse('c', who);
      const source = await makeArtifact(who, { media: true });
      const item = (await addTeamCopy({ universeId, person: personOf(who), artifactId: source.id }, ctx())).item;
      const keys = await libraryFileKeysOf(universeId);
      expect(keys).toHaveLength(2);
      for (const key of keys) expect(store.files.has(key)).toBe(true);
      await createShelf({ universeId, person: personOf(who), name: 'Shelf' }, ctx());
      await prisma.universe.delete({ where: { id: universeId } });
      expect(await prisma.libraryItem.count({ where: { id: item.id } })).toBe(0);
      expect(await prisma.libraryItemVersion.count({ where: { itemId: item.id } })).toBe(0);
      expect(await prisma.libraryShelf.count({ where: { universeId } })).toBe(0);
      await removeLibraryFiles(keys, ctx());
      for (const key of keys) expect(store.files.has(key)).toBe(false);
      // The person's own artifact is untouched
      expect(await prisma.artifact.count({ where: { id: source.id } })).toBe(1);
    });
  });

  describe('the list and search', () => {
    test('search covers this Library only, by title, Brick name or who added it, and pages never skip or repeat', async () => {
      const needle = `Zebra${tag}`;
      const mineInA = await makeArtifact('maker');
      await prisma.artifact.update({ where: { id: mineInA.id }, data: { title: `${needle} plan` } });
      await prisma.artifactVersion.updateMany({ where: { artifactId: mineInA.id }, data: { title: `${needle} plan` } });
      await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: mineInA.id }, ctx());
      const mineInB = await makeArtifact('otherowner');
      await prisma.artifactVersion.updateMany({ where: { artifactId: mineInB.id }, data: { title: `${needle} in B` } });
      await addTeamCopy({ universeId: universes.b, person: personOf('otherowner'), artifactId: mineInB.id }, ctx());

      const found = await listTeamLibrary({ universeId: universes.a, person: personOf('member'), query: needle.toLowerCase() }, ctx());
      expect(found.items.map((item) => item.title)).toEqual([`${needle} plan`]);
      expect((await listTeamLibrary({ universeId: universes.a, person: personOf('member'), query: 'Scout' }, ctx())).items.length).toBeGreaterThan(0);
      // % and _ are text, not wildcards
      expect((await listTeamLibrary({ universeId: universes.a, person: personOf('member'), query: '%' }, ctx())).items).toEqual([]);

      const seen: string[] = [];
      let offset = 0;
      let pages = 0;
      for (;;) {
        const page = await listTeamLibrary({ universeId: universes.a, person: personOf('member'), offset }, ctx());
        seen.push(...page.items.map((item) => item.id));
        pages += 1;
        if (page.next === null || pages > 20) break;
        offset = page.next;
      }
      expect(new Set(seen).size).toBe(seen.length);
      expect(seen.length).toBe(await prisma.libraryItem.count({ where: { universeId: universes.a, withdrawnAt: null } }));
    });
  });

  describe('through the one address everyone reaches', () => {
    test('a "Just you" pass and a Library pass both work, and a miss is the same plain not found', async () => {
      const source = await makeArtifact('maker');
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      const token = tokenOf((await openTeamCopy(item.id, personOf('member'), null, ctx())).version.url as string);
      expect((await servePassFile(request(token, 1, 'index.html'), ctx())).status).toBe(200);
      // servePrivateFile alone, for the same address, finds no artifact pass
      expect(await refused(servePrivateFile(request(token, 1, 'index.html'), ctx()))).toBe('not_found');
      expect(await refused(servePassFile(request('y'.repeat(43), 1, 'index.html'), ctx()))).toBe('not_found');
    });
  });
});
