/**
 * The team Library against a real database: every rule of brief 2 (discover-build-10-dec) as a test. The bucket is in memory.
 * Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest --runInBand __tests__/api/library-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { Prisma } from '@prisma/client';

import { prisma } from '@/lib/db';
import { ensureBuiltInRoles } from '@/lib/roles';
import { flag } from '@/lib/permissions';
import { joinUniverse, leaveUniverse } from '@/lib/universe-members';
import { ArtifactError } from '@/lib/artifacts';
import { copyArtifact, deleteArtifact, publishArtifact, restoreVersion, servePrivateFile, setSharing, UNKNOWN_OUTCOME_WAIT_MS, unpublishArtifact, WRITE_ROOM_MS } from '@/lib/artifact-service';
import { artifactFiles } from '@/lib/artifact-storage';
import {
  addTeamCopy,
  checkTeamCopy,
  createShelf,
  deleteShelf,
  deleteTeamCopy,
  libraryAccess,
  pageHash,
  listShelves,
  libraryPassLifeMs,
  listTeamCopyVersions,
  listTeamLibrary,
  openTeamCopy,
  placeOnShelf,
  readTeamCopyForBrick,
  retireLibraryFiles,
  setLibraryLockWait,
  resetLibraryBusyReport,
  LIBRARY_QUEUE_MS,
  LIBRARY_TRANSACTION_MS,
  removeFromShelf,
  renameShelf,
  reorderShelf,
  restoreTeamCopy,
  serveLibraryFile,
  updateTeamCopy,
  withdrawTeamCopy,
} from '@/lib/library-service';
import { clearTeamCopyReports, listLibraryTeams, reportTeamCopy } from '@/lib/library-game';
import { followPublish, followTeamCopy } from '@/lib/library-follow';
import { acceptOffer, startOffer } from '@/lib/ownership-offer';
import { POST as teamsRoute } from '@/app/api/library/teams/route';
import { closePlatformReport, openPlatformReports } from '@/lib/library-platform-reports';
import { DELETE as putBackRoute, GET as reportsRoute, PATCH as closeRoute, POST as removeRoute } from '@/app/api/admin/library-reports/route';
import { PATCH as patchUniverse } from '@/app/api/admin/universes/[id]/route';
import { putBackForUniverse, removedByUniverse, removeForUniverse } from '@/lib/library-platform-removals';
import { POST as reportRoute } from '@/app/api/library/items/[id]/report/route';
import { servePassFile } from '@/lib/pass-files';
import { MAX_COPY_DEPTH } from '@/lib/discover';
import { hashOf } from '@/lib/artifact-pass';
import { runLibrarySweep, startLibrarySweep, stopLibrarySweep } from '@/lib/library-sweep';
import { POST as updateRoute } from '@/app/api/library/items/[id]/update/route';
import { MAX_LIBRARY_ITEMS, MAX_OPEN_PASSES, MAX_SHELF_ITEMS, MAX_SHELVES } from '@/lib/library';
import { POST as addRoute } from '@/app/api/library/items/route';
import { POST as checkRoute } from '@/app/api/library/check/route';
import { POST as openRoute } from '@/app/api/library/items/[id]/open/route';
import { POST as withdrawRoute } from '@/app/api/library/items/[id]/withdraw/route';
import { POST as listRoute } from '@/app/api/library/list/route';
import { POST as createShelfRoute } from '@/app/api/library/shelves/route';
import { DELETE as deleteUniverseRoute } from '@/app/api/admin/universes/[id]/route';
import { db as store, fakeFiles } from '../helpers/artifacts-db';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn(), captureMessage: jest.fn() }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
// Who the session is, for the routes that read one (the Universe delete). The game's own routes ask for the admin token instead.
const mockedSession: { current: { id: string; isSuperAdmin: boolean } | null } = { current: null };
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => mockedSession.current) }));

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
      makerName: 'Brick',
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

/**
 * A copy whose origin is gone. The database refuses to INSERT a copy of a page that is not there (trigger artifacts_copy_needs_source, 15 Dec), so the
 * origin is made, copied, and then deleted: the way a real copy ends up pointing at a page that was removed later.
 */
async function makeOrphanCopy(who: string) {
  const origin = await makeArtifact(who);
  const copy = await makeArtifact(who, { copiedFromId: origin.id });
  await prisma.artifact.delete({ where: { id: origin.id } });
  return copy;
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

/** Update team copy from the latest version of the original, as the old default did: the version is always named now, so the test names it. */
async function updateLatest(input: { itemId: string; person: Parameters<typeof updateTeamCopy>[0]['person'] }, context: Parameters<typeof updateTeamCopy>[1]) {
  const item = await prisma.libraryItem.findUnique({ where: { id: input.itemId }, select: { sourceArtifactId: true } });
  const source = item?.sourceArtifactId ? await prisma.artifact.findUnique({ where: { id: item.sourceArtifactId }, select: { latestVersion: true } }) : null;
  return updateTeamCopy({ ...input, version: source?.latestVersion ?? 1 }, context);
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
  let retireScope: jest.SpyInstance | null = null;
  let pendingScope: jest.SpyInstance | null = null;

  beforeAll(async () => {
    // The list of files to remove is shared with everything else in the database: every pass of it made by this suite (a delete runs
    // one) looks only at the files of its own fixtures, so no one else's listing is taken off the list by a bucket that is only in memory
    const realList = prisma.artifactRetiredFile.findMany.bind(prisma.artifactRetiredFile) as (args: Prisma.ArtifactRetiredFileFindManyArgs) => Promise<unknown>;
    retireScope = jest.spyOn(prisma.artifactRetiredFile, 'findMany').mockImplementation(((args: Prisma.ArtifactRetiredFileFindManyArgs = {}) =>
      realList({
        ...args,
        where: { AND: [args.where ?? {}, { OR: [...Object.values(universes).map((id) => ({ key: { startsWith: `library/${id}/` } })), { key: { startsWith: `queued/${tag}/` } }] }] },
      })) as never);
    const realPending = prisma.libraryPendingFile.findMany.bind(prisma.libraryPendingFile) as (args: Prisma.LibraryPendingFileFindManyArgs) => Promise<unknown>;
    pendingScope = jest.spyOn(prisma.libraryPendingFile, 'findMany').mockImplementation(((args: Prisma.LibraryPendingFileFindManyArgs = {}) =>
      realPending({
        ...args,
        where: { AND: [args.where ?? {}, { OR: [...Object.values(universes).map((id) => ({ key: { startsWith: `library/${id}/` } })), { key: { startsWith: `queued/${tag}/` } }] }] },
      })) as never);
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
    retireScope?.mockRestore();
    pendingScope?.mockRestore();
    if (orbit === undefined) delete process.env.NEXT_PUBLIC_API_URL;
    else process.env.NEXT_PUBLIC_API_URL = orbit;
    if (retry === undefined) delete process.env.ARTIFACT_PASS_RETRY_SECONDS;
    else process.env.ARTIFACT_PASS_RETRY_SECONDS = retry;
    await prisma.universe.deleteMany({ where: { id: { in: Object.values(universes) } } });
    // The delete lists every file of the fixtures for the bucket: take back exactly those rows, never the whole list
    await prisma.artifactRetiredFile.deleteMany({ where: { OR: [...Object.values(universes).map((id) => ({ key: { startsWith: `library/${id}/` } })), { key: { startsWith: `queued/${tag}/` } }] } });
    await prisma.libraryPendingFile.deleteMany({ where: { OR: [...Object.values(universes).map((id) => ({ key: { startsWith: `library/${id}/` } })), { key: { startsWith: `queued/${tag}/` } }] } });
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

  describe('the Library follows Publish', () => {
    const versions = async (itemId: string) => (await prisma.libraryItemVersion.findMany({ where: { itemId }, orderBy: { number: 'asc' }, select: { sourceVersion: true } })).map((row) => row.sourceVersion);
    const add = async (who: string, artifactId: string, version = 1, follow = true) => (await addTeamCopy({ universeId: universes.a, person: personOf(who), artifactId, version, follow }, ctx())).item;
    const published = (artifactId: string, version: number | null) => prisma.artifact.update({ where: { id: artifactId }, data: { publishedVersion: version } });
    // As the publish route does it: the artifact says which version is published, then the Libraries follow
    const receipt = async (artifactId: string, version: number, who = 'maker') => {
      await published(artifactId, version);
      return followPublish({ artifactId, version, person: personOf(who) }, ctx());
    };
    const publish = async (artifactId: string, version: number, who = 'maker') => (await receipt(artifactId, version, who)).places;

    test('a newer publish waits while an earlier one is being written to the Library', async () => {
      const source = await makeArtifact('maker', { versions: 3 });
      const item = await add('maker', source.id);
      const since = (await prisma.libraryItem.findUniqueOrThrow({ where: { id: item.id } })).followsSince!;
      await published(source.id, 2);
      let landed = false;
      let later: Promise<void> | undefined;
      // Asked inside the write, after it has seen that version 2 is the published one
      const check = async () => {
        later = published(source.id, 3).then(() => { landed = true; });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(landed).toBe(false);
        return true;
      };
      await updateTeamCopy({ itemId: item.id, person: personOf('maker'), version: 2 }, ctx(), { whilePublished: true, following: { since, check } });
      await later;
      expect(landed).toBe(true);
      expect(await versions(item.id)).toEqual([1, 2]);
    });

    test('no Library follows: the receipt is complete and empty', async () => {
      const source = await makeArtifact('maker', { versions: 2 });
      expect(await receipt(source.id, 2)).toEqual({ complete: true, places: [] });
    });

    test('the Libraries cannot be looked up: the receipt says unknown, and the publish stands', async () => {
      const source = await makeArtifact('maker', { versions: 2 });
      const item = await add('maker', source.id);
      const down = jest.spyOn(prisma.libraryItem, 'findMany').mockRejectedValueOnce(new Error('the database is busy'));
      expect(await receipt(source.id, 2)).toEqual({ complete: false, places: [] });
      down.mockRestore();
      expect((await prisma.artifact.findUnique({ where: { id: source.id }, select: { publishedVersion: true } }))?.publishedVersion).toBe(2);
      // What the Share panel reads next says which one is left, without publishing again
      expect((await listLibraryTeams({ person: personOf('maker'), artifactId: source.id })).teams.find((team) => team.id === universes.a)?.copy).toMatchObject({ follows: true, behind: true });
      await updateTeamCopy({ itemId: item.id, person: personOf('maker'), version: 2 }, ctx());
      expect(await versions(item.id)).toEqual([1, 2]);
    });

    test('a read that fails after one team took it keeps that one and names the other as failed', async () => {
      const source = await makeArtifact('maker', { versions: 2 });
      const inA = await add('maker', source.id);
      const inB = (await addTeamCopy({ universeId: universes.b, person: personOf('maker'), artifactId: source.id, version: 1, follow: true }, ctx())).item;
      const put = fakeFiles.put.bind(fakeFiles);
      let down: jest.SpyInstance | undefined;
      // Once team A has its file, the next read of a universe (team B's) fails
      const first = jest.spyOn(fakeFiles, 'put').mockImplementationOnce(async (...args: Parameters<typeof put>) => {
        await put(...args);
        const real = prisma.universe.findUnique.bind(prisma.universe) as unknown as (args: Prisma.UniverseFindUniqueArgs) => Promise<unknown>;
        down = jest.spyOn(prisma.universe, 'findUnique').mockImplementation(((args: Prisma.UniverseFindUniqueArgs) =>
          args.where.id === universes.b ? Promise.reject(new Error('the database is busy')) : real(args)) as unknown as typeof prisma.universe.findUnique);
      });
      const answer = await receipt(source.id, 2);
      first.mockRestore();
      down?.mockRestore();
      expect(answer.complete).toBe(true);
      expect(answer.places.map((place) => [place.itemId, place.result])).toEqual([[inA.id, 'updated'], [inB.id, 'failed']]);
      // Only the unfinished one is left; the confirmed one is not written again
      await updateTeamCopy({ itemId: inB.id, person: personOf('maker'), version: 2 }, ctx());
      expect(await versions(inA.id)).toEqual([1, 2]);
      expect(await versions(inB.id)).toEqual([1, 2]);
    });

    test('an item added now takes the next published version; asked again it is not done twice', async () => {
      const source = await makeArtifact('maker', { versions: 3 });
      const item = await add('maker', source.id);
      expect(await publish(source.id, 2)).toEqual([{ itemId: item.id, universeId: universes.a, name: 'Team a', result: 'updated' }]);
      expect(await publish(source.id, 2)).toMatchObject([{ result: 'current' }]);
      await published(source.id, 3);
      const both = await Promise.all([publish(source.id, 3), publish(source.id, 3)]);
      expect(both.flat().map((place) => place.result).filter((result) => result === 'updated')).toHaveLength(1);
      expect(both.flat().every((place) => place.result === 'updated' || place.result === 'current')).toBe(true);
      expect(await versions(item.id)).toEqual([1, 2, 3]);
    });

    test('an item from before stays as it is until its maker says so, and then takes the published version at once', async () => {
      const source = await makeArtifact('maker', { versions: 3, openScope: 'link' });
      const item = await add('maker', source.id);
      await prisma.libraryItem.update({ where: { id: item.id }, data: { followsSince: null } });
      await prisma.artifact.update({ where: { id: source.id }, data: { publishedVersion: 2 } });
      expect(await publish(source.id, 2)).toEqual([]);
      expect(await versions(item.id)).toEqual([1]);
      expect((await listLibraryTeams({ person: personOf('maker'), artifactId: source.id })).teams.find((team) => team.id === universes.a)?.copy).toMatchObject({ follows: false, behind: true });

      expect(await refused(followTeamCopy(item.id, personOf('owner'), undefined, ctx()))).toBe('maker_only');
      expect(await followTeamCopy(item.id, personOf('maker'), undefined, ctx())).toEqual({ follows: true });
      expect(await versions(item.id)).toEqual([1, 2]);
      expect((await listLibraryTeams({ person: personOf('maker'), artifactId: source.id })).teams.find((team) => team.id === universes.a)?.copy).toMatchObject({ follows: true, behind: false });
    });

    test('a catch-up never writes an older version over one published while it was on its way', async () => {
      const source = await makeArtifact('maker', { versions: 3, openScope: 'link' });
      const item = await add('maker', source.id, 1, false);
      await published(source.id, 2);
      const put = fakeFiles.put.bind(fakeFiles);
      // While "Keep it updated" carries version 2 in, version 3 is published (the item does not follow yet, so nobody else takes it)
      const slow = jest.spyOn(fakeFiles, 'put').mockImplementationOnce(async (...args: Parameters<typeof put>) => {
        await put(...args);
        await published(source.id, 3);
      });
      expect(await followTeamCopy(item.id, personOf('maker'), undefined, ctx())).toEqual({ follows: true });
      slow.mockRestore();
      expect(await versions(item.id)).toEqual([1, 3]);
    });

    // Nothing is held in the process between two of these, so they meet here as they would on two servers
    const yes = (itemId: string) => followTeamCopy(itemId, personOf('maker'), undefined, ctx());
    const notFollowing = async () => {
      const source = await makeArtifact('maker', { versions: 2, openScope: 'link' });
      const item = await add('maker', source.id, 1, false);
      await published(source.id, 2);
      return item;
    };
    const followsNow = async (itemId: string) => (await prisma.libraryItem.findUniqueOrThrow({ where: { id: itemId } })).followsSince !== null;

    test('a second “Keep it updated” does the work itself, and its yes stays true when the first then fails', async () => {
      const item = await notFollowing();
      // The first one's upload fails only after a second yes, that read its mark, has answered
      const failing = jest.spyOn(fakeFiles, 'put').mockImplementationOnce(async () => {
        expect(await yes(item.id)).toEqual({ follows: true });
        throw new Error('the bucket is away');
      });
      expect(await yes(item.id)).toEqual({ follows: true });
      failing.mockRestore();
      expect(await versions(item.id)).toEqual([1, 2]);
      expect(await followsNow(item.id)).toBe(true);
    });

    test('a second “Keep it updated” says no when the first is refused before it has brought anything in', async () => {
      const item = await notFollowing();
      const put = fakeFiles.put.bind(fakeFiles);
      let second: Promise<string> = Promise.resolve('');
      let uploading = () => {};
      let firstFailed = () => {};
      const secondUploading = new Promise<void>((done) => (uploading = done));
      const firstAnswered = new Promise<void>((done) => (firstFailed = done));
      const held = jest
        .spyOn(fakeFiles, 'put')
        .mockImplementationOnce(async () => {
          second = yes(item.id).then(() => 'followed', () => 'refused');
          await secondUploading;
          throw new Error('the bucket is away');
        })
        // The second one's upload lands only once the first has taken its mark back
        .mockImplementationOnce(async (...args: Parameters<typeof put>) => {
          uploading();
          await firstAnswered;
          await put(...args);
        });
      await expect(yes(item.id)).rejects.toThrow('the bucket is away');
      firstFailed();
      expect(await second).toBe('refused');
      held.mockRestore();
      expect(await versions(item.id)).toEqual([1]);
      expect(await followsNow(item.id)).toBe(false);
    });

    /** Runs `then` right after the mark of the next yes is written, before that yes goes on. */
    const afterTheMark = (then: () => Promise<unknown>) => {
      const real = prisma.libraryItem.updateMany.bind(prisma.libraryItem) as unknown as (args: unknown) => Promise<unknown>;
      return jest.spyOn(prisma.libraryItem, 'updateMany').mockImplementationOnce((async (args: unknown) => {
        const written = await real(args);
        await then();
        return written;
      }) as never);
    };

    test('a “Keep it updated” answered from what is already held keeps its follow when an earlier one is then refused', async () => {
      const source = await makeArtifact('maker', { versions: 3, openScope: 'link' });
      await published(source.id, 2);
      const item = await add('maker', source.id, 2, false);
      await prisma.artifactVersion.update({ where: { artifactId_number: { artifactId: source.id, number: 3 } }, data: { askedById: people.member.id } });
      const first = afterTheMark(async () => {
        // The second finds the mark, and the team already holds the version: it writes none of its own
        expect(await yes(item.id)).toEqual({ follows: true });
        await published(source.id, 3);
      });
      expect(await refused(yes(item.id))).toBe('no_authority');
      first.mockRestore();
      expect(await versions(item.id)).toEqual([2]);
      expect(await followsNow(item.id)).toBe(true);
    });

    test('“Keep it updated” on a version already held does not follow when its maker left and joined again meanwhile', async () => {
      await makeUser(`held${tag}`);
      await join('a', `held${tag}`);
      const source = await makeArtifact(`held${tag}`, { versions: 2, openScope: 'link' });
      await published(source.id, 2);
      const item = await add(`held${tag}`, source.id, 2, false);
      const gone = afterTheMark(async () => {
        await prisma.universeMember.deleteMany({ where: { universeId: universes.a, userId: people[`held${tag}`].id } });
        await new Promise((resolve) => setTimeout(resolve, 20));
        await join('a', `held${tag}`);
      });
      expect(await refused(followTeamCopy(item.id, personOf(`held${tag}`), undefined, ctx()))).toBe('stale_version');
      gone.mockRestore();
      expect(await followsNow(item.id)).toBe(false);
    });

    test('“Keep it updated” never takes the Library back from a newer version it was given by hand', async () => {
      const source = await makeArtifact('maker', { versions: 6, openScope: 'link' });
      const item = await add('maker', source.id, 5, false);
      await published(source.id, 3);
      expect(await followTeamCopy(item.id, personOf('maker'), undefined, ctx())).toEqual({ follows: true });
      expect(await versions(item.id)).toEqual([5]);
      expect((await listLibraryTeams({ person: personOf('maker'), artifactId: source.id })).teams.find((team) => team.id === universes.a)?.copy).toMatchObject({ follows: true, behind: false });
      expect(await publish(source.id, 5)).toMatchObject([{ itemId: item.id, result: 'current' }]);
      expect(await publish(source.id, 6)).toMatchObject([{ itemId: item.id, result: 'updated' }]);
      expect(await versions(item.id)).toEqual([5, 6]);
    });

    test('a rule that refuses keeps the Library’s version and says which', async () => {
      const source = await makeArtifact('maker', { versions: 3 });
      const item = await add('maker', source.id);
      await prisma.artifactVersion.update({ where: { artifactId_number: { artifactId: source.id, number: 2 } }, data: { askedById: people.member.id } });
      expect(await publish(source.id, 2)).toMatchObject([{ itemId: item.id, result: 'refused', reason: 'no_authority' }]);
      await prisma.libraryItem.update({ where: { id: item.id }, data: { followsSince: null } });
      expect(await refused(followTeamCopy(item.id, personOf('maker'), undefined, ctx()))).toBe('no_authority');
      expect(await prisma.libraryItem.findUnique({ where: { id: item.id }, select: { followsSince: true, latestVersion: true } })).toEqual({ followsSince: null, latestVersion: 1 });
    });

    test('following ends when the maker leaves, and does not come back with them', async () => {
      await makeUser('leaver');
      await join('a', 'leaver');
      const source = await makeArtifact('leaver', { versions: 3 });
      const item = await add('leaver', source.id);
      await leaveUniverse(prisma, universes.a, people.leaver.id);
      expect(await publish(source.id, 2, 'leaver')).toEqual([]);
      await join('a', 'leaver');
      expect(await publish(source.id, 3, 'leaver')).toEqual([]);
      expect(await versions(item.id)).toEqual([1]);
    });

    test('one team failing does not stop another, and only that one is left to do', async () => {
      const source = await makeArtifact('maker', { versions: 2 });
      const inA = await add('maker', source.id);
      const inB = (await addTeamCopy({ universeId: universes.b, person: personOf('maker'), artifactId: source.id, version: 1, follow: true }, ctx())).item;
      const failing = jest.spyOn(fakeFiles, 'put').mockRejectedValueOnce(new Error('the bucket is down'));
      const places = await publish(source.id, 2);
      failing.mockRestore();
      expect(places.map((place) => [place.itemId, place.result])).toEqual([[inA.id, 'failed'], [inB.id, 'updated']]);
      await updateTeamCopy({ itemId: inA.id, person: personOf('maker'), version: 2 }, ctx());
      expect(await versions(inA.id)).toEqual([1, 2]);
      expect(await versions(inB.id)).toEqual([1, 2]);
    });

    test('its maker takes it out and adds it again; nobody else puts it back', async () => {
      const source = await makeArtifact('maker', { versions: 3 });
      const item = await add('maker', source.id);
      expect((await withdrawTeamCopy(item.id, personOf('maker'), ctx())).item).toMatchObject({ withdrawn: true, removedByMaker: true });
      expect(await publish(source.id, 2)).toEqual([]);
      expect(await refused(restoreTeamCopy(item.id, personOf('owner'), ctx()))).toBe('removed_by_maker');
      expect((await checkTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 3 }, ctx())).action).toBe('add');
      const again = await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 3, follow: true }, ctx());
      expect(again.item).toMatchObject({ id: item.id, withdrawn: false, latestVersion: 2 });
      expect(await versions(item.id)).toEqual([1, 3]);
      // Taken out again and added at the version it holds: the same item comes back, with no new version
      await withdrawTeamCopy(item.id, personOf('maker'), ctx());
      expect((await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 3 }, ctx())).item).toMatchObject({ id: item.id, withdrawn: false, latestVersion: 2 });
    });

    test('added back with a shelf picked, it goes on that shelf, at its old version or a new one', async () => {
      const source = await makeArtifact('owner', { versions: 2 });
      const item = await add('owner', source.id, 1);
      const shelfIn = async (name: string) => (await createShelf({ universeId: universes.a, person: personOf('owner'), name }, ctx())).shelf.id;
      const addBack = async (version: number, shelfId: string) => {
        await withdrawTeamCopy(item.id, personOf('owner'), ctx());
        return (await addTeamCopy({ universeId: universes.a, person: personOf('owner'), artifactId: source.id, version, shelfId }, ctx())).item;
      };
      const first = await shelfIn('Brought back as it was');
      expect((await addBack(1, first)).shelfIds).toEqual([first]);
      const second = await shelfIn('Brought back newer');
      expect((await addBack(2, second)).shelfIds.sort()).toEqual([first, second].sort());
      // On it already: nothing is doubled
      expect((await addBack(2, second)).shelfIds).toHaveLength(2);
    });

    test('an add that does not ask to follow keeps its version, also when it brings an item back', async () => {
      const source = await makeArtifact('maker', { versions: 3 });
      const item = await add('maker', source.id, 1, false);
      expect(await publish(source.id, 2)).toEqual([]);
      expect(await versions(item.id)).toEqual([1]);
      await withdrawTeamCopy(item.id, personOf('maker'), ctx());
      await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 2 }, ctx());
      expect(await publish(source.id, 3)).toEqual([]);
      expect(await versions(item.id)).toEqual([1, 2]);
    });

    test('an add that says nothing about following does not follow', async () => {
      const source = await makeArtifact('maker', { versions: 2 });
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 1 }, ctx())).item;
      expect(await publish(source.id, 2)).toEqual([]);
      expect(await versions(item.id)).toEqual([1]);
    });

    /** A team of its own that `owner` made, with `other` in it, so its ownership can be passed on. */
    const teamToPassOn = async (key: string, owner: string, other: string) => {
      await makeUniverse(key, owner);
      await join(key, other);
      return { id: universes[key], name: `Team ${key}`, ownerId: people[owner].id };
    };
    const passOn = async (universe: { id: string; name: string; ownerId: string }, to: string) => {
      const offer = await startOffer({ universe, by: { id: universe.ownerId, isSuperAdmin: false }, toUserId: people[to].id, typedName: universe.name });
      await acceptOffer({ offerId: offer.id, userId: people[to].id });
    };
    const addTo = async (universeId: string, artifactId: string) => (await addTeamCopy({ universeId, person: personOf('maker'), artifactId, version: 1, follow: true }, ctx())).item;
    const later = () => new Promise((done) => setTimeout(done, 20));

    test('owning the team later does not bring back a follow that ended when its maker left', async () => {
      await makeUser('passer');
      const team = await teamToPassOn('left', 'passer', 'maker');
      const source = await makeArtifact('maker', { versions: 2 });
      const item = await addTo(team.id, source.id);
      await later();
      await leaveUniverse(prisma, team.id, people.maker.id);
      await join('left', 'maker');
      await passOn(team, 'maker');
      expect(await publish(source.id, 2)).toEqual([]);
      expect(await versions(item.id)).toEqual([1]);
    });

    test('handing the team on does not end its maker’s follow, also when they had no membership of their own', async () => {
      await makeUser('heir');
      const team = await teamToPassOn('handed', 'maker', 'heir');
      const source = await makeArtifact('maker', { versions: 2 });
      const item = await addTo(team.id, source.id);
      await later();
      await passOn(team, 'heir');
      expect(await publish(source.id, 2)).toMatchObject([{ result: 'updated' }]);
      expect(await versions(item.id)).toEqual([1, 2]);
    });

    test('a member who follows keeps following when the team becomes theirs', async () => {
      await makeUser('giver');
      const team = await teamToPassOn('given', 'giver', 'maker');
      const source = await makeArtifact('maker', { versions: 2 });
      const item = await addTo(team.id, source.id);
      await later();
      await passOn(team, 'maker');
      expect(await publish(source.id, 2)).toMatchObject([{ result: 'updated' }]);
      expect(await versions(item.id)).toEqual([1, 2]);
    });

    /** The other way an owner changes: the admin route, as a service calls it. */
    const passOnByRoute = async (universeId: string, ownerId: string, meanwhile?: () => Promise<unknown>) => {
      const saved = process.env.ADMIN_API_TOKEN;
      process.env.ADMIN_API_TOKEN = 'hand-over-token';
      // Runs between the route's read of the universe and its write: the look-up of the new owner
      const between = meanwhile && jest.spyOn(prisma.user, 'findUnique').mockImplementationOnce((async () => {
        await meanwhile();
        return { id: ownerId };
      }) as never);
      try {
        const request = new NextRequest(`http://orbit.test/api/admin/universes/${universeId}`, { method: 'PATCH', body: JSON.stringify({ ownerId }), headers: { 'content-type': 'application/json', authorization: 'Bearer hand-over-token' } });
        return (await patchUniverse(request, { params: Promise.resolve({ id: universeId }) })).status;
      } finally {
        if (between) between.mockRestore();
        if (saved === undefined) delete process.env.ADMIN_API_TOKEN;
        else process.env.ADMIN_API_TOKEN = saved;
      }
    };
    const ownership = (id: string) => prisma.universe.findUniqueOrThrow({ where: { id }, select: { ownerId: true, ownerSince: true, previousOwnerId: true } });
    const joinedAt = async (universeId: string, who: string) => (await prisma.universeMember.findUniqueOrThrow({ where: { universeId_userId: { universeId, userId: people[who].id } } })).joinedAt;

    test('handed on through the admin route: dated, and an owner who stays a member keeps their follow', async () => {
      await makeUser('routeheir');
      const team = await teamToPassOn('routed', 'maker', 'routeheir');
      const source = await makeArtifact('maker', { versions: 2 });
      const item = await addTo(team.id, source.id);
      await later();
      // A membership of their own only from now, long after they took the team over
      await join('routed', 'maker');
      const before = await ownership(team.id);
      const joined = await joinedAt(team.id, 'maker');
      // Naming the owner it already has changes nothing
      expect(await passOnByRoute(team.id, people.maker.id)).toBe(200);
      expect(await ownership(team.id)).toEqual(before);
      expect(await joinedAt(team.id, 'maker')).toEqual(joined);

      expect(await passOnByRoute(team.id, people.routeheir.id)).toBe(200);
      expect(await ownership(team.id)).toEqual({ ownerId: people.routeheir.id, ownerSince: expect.any(Date), previousOwnerId: people.maker.id });
      expect((await joinedAt(team.id, 'maker')) < joined).toBe(true);
      expect(await publish(source.id, 2)).toMatchObject([{ result: 'updated' }]);
      expect(await versions(item.id)).toEqual([1, 2]);
    });

    test('made owner through the admin route after leaving: the ended follow does not start again', async () => {
      await makeUser('routepasser');
      const team = await teamToPassOn('routeleft', 'routepasser', 'maker');
      const source = await makeArtifact('maker', { versions: 2 });
      const item = await addTo(team.id, source.id);
      await later();
      await leaveUniverse(prisma, team.id, people.maker.id);
      await join('routeleft', 'maker');
      expect(await passOnByRoute(team.id, people.maker.id)).toBe(200);
      expect(await publish(source.id, 2)).toEqual([]);
      expect(await versions(item.id)).toEqual([1]);
    });

    test('the admin route writes nothing when the owner changed while it was handing the team on', async () => {
      await makeUser('routefirst');
      await makeUser('routesecond');
      const team = await teamToPassOn('routerace', 'maker', 'routefirst');
      await later();
      await join('routerace', 'maker');
      const joined = await joinedAt(team.id, 'maker');
      const status = await passOnByRoute(team.id, people.routesecond.id, () => prisma.universe.update({ where: { id: team.id }, data: { ownerId: people.routefirst.id } }));
      expect(status).toBe(409);
      expect((await ownership(team.id)).ownerId).toBe(people.routefirst.id);
      // Nothing of the refused hand-over stays, the membership included
      expect(await joinedAt(team.id, 'maker')).toEqual(joined);
    });

    test('a slower, earlier publish never lands on top of a later one', async () => {
      const source = await makeArtifact('maker', { versions: 3 });
      const item = await add('maker', source.id);
      const put = fakeFiles.put.bind(fakeFiles);
      // While version 2 is on its way into the Library, version 3 is published and gets there first
      const slow = jest.spyOn(fakeFiles, 'put').mockImplementationOnce(async (...args: Parameters<typeof put>) => {
        await put(...args);
        expect(await publish(source.id, 3)).toMatchObject([{ result: 'updated' }]);
      });
      // The later publish has taken over: this receipt does not claim to know the Libraries
      expect(await receipt(source.id, 2)).toEqual({ complete: false, places: [] });
      slow.mockRestore();
      expect(await versions(item.id)).toEqual([1, 3]);
    });

    test('stopped following while a publish is on its way: the Library keeps what its maker chose', async () => {
      const source = await makeArtifact('maker', { versions: 2 });
      const item = await add('maker', source.id, 1);
      const put = fakeFiles.put.bind(fakeFiles);
      // While version 2 is being copied, its maker takes the item out and adds version 1 back without following
      const again = jest.spyOn(fakeFiles, 'put').mockImplementationOnce(async (...args: Parameters<typeof put>) => {
        await put(...args);
        await withdrawTeamCopy(item.id, personOf('maker'), ctx());
        await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 1 }, ctx());
      });
      expect(await receipt(source.id, 2)).toEqual({ complete: true, places: [] });
      again.mockRestore();
      expect(await versions(item.id)).toEqual([1]);
    });

    test('“Keep it updated” on an item taken out meanwhile says it is not there, not that it follows', async () => {
      const source = await makeArtifact('maker', { versions: 1 });
      const item = await add('maker', source.id, 1, false);
      const real = prisma.libraryItem.updateMany.bind(prisma.libraryItem) as unknown as (args: unknown) => Promise<unknown>;
      // Taken out just before the yes is written down
      const out = jest.spyOn(prisma.libraryItem, 'updateMany').mockImplementationOnce((async (args: unknown) => {
        await withdrawTeamCopy(item.id, personOf('maker'), ctx());
        return real(args);
      }) as never);
      expect(await refused(followTeamCopy(item.id, personOf('maker'), undefined, ctx()))).toBe('not_found');
      out.mockRestore();
      expect((await prisma.libraryItem.findUnique({ where: { id: item.id }, select: { followsSince: true } }))?.followsSince).toBeNull();
    });

    test('“Keep it updated” started before its maker left and joined again does not follow; asked again, it does', async () => {
      await makeUser(`rejoin${tag}`);
      await join('a', `rejoin${tag}`);
      const source = await makeArtifact(`rejoin${tag}`, { versions: 3, openScope: 'link' });
      const item = await add(`rejoin${tag}`, source.id, 1, false);
      await published(source.id, 2);
      const put = fakeFiles.put.bind(fakeFiles);
      const slow = jest.spyOn(fakeFiles, 'put').mockImplementationOnce(async (...args: Parameters<typeof put>) => {
        await put(...args);
        await prisma.universeMember.deleteMany({ where: { universeId: universes.a, userId: people[`rejoin${tag}`].id } });
        await new Promise((resolve) => setTimeout(resolve, 20));
        await join('a', `rejoin${tag}`);
      });
      expect(await refused(followTeamCopy(item.id, personOf(`rejoin${tag}`), undefined, ctx()))).toBe('stale_version');
      slow.mockRestore();
      expect((await prisma.libraryItem.findUnique({ where: { id: item.id }, select: { followsSince: true } }))?.followsSince).toBeNull();
      expect(await followTeamCopy(item.id, personOf(`rejoin${tag}`), undefined, ctx())).toEqual({ follows: true });
      expect(await publish(source.id, 3, `rejoin${tag}`)).toMatchObject([{ itemId: item.id, result: 'updated' }]);
    });

    test('two adds back at once: the one that comes second never writes its version over the first', async () => {
      const source = await makeArtifact('maker', { versions: 3 });
      const item = await add('maker', source.id, 1, false);
      await withdrawTeamCopy(item.id, personOf('maker'), ctx());
      const addBack = (version: number) => addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version }, ctx());
      const real = prisma.libraryItem.findUnique.bind(prisma.libraryItem) as unknown as (args: { where: { id?: string } }) => Promise<unknown>;
      let landed = false;
      // The other add lands after this one saw the copy as taken out, and before it reads the copy to write
      const spy = jest.spyOn(prisma.libraryItem, 'findUnique').mockImplementation((async (args: { where: { id?: string } }) => {
        if (args.where.id === item.id && !landed) {
          landed = true;
          await addBack(3);
        }
        return real(args);
      }) as never);
      expect(await refused(addBack(2))).toBe('already_in_library');
      spy.mockRestore();
      expect(await versions(item.id)).toEqual([1, 3]);
    });

    test('“Keep it updated” never undoes a later add back without following, however late it lands', async () => {
      const source = await makeArtifact('maker', { versions: 2, openScope: 'link' });
      const item = await add('maker', source.id, 1, false);
      await published(source.id, 2);
      const put = fakeFiles.put.bind(fakeFiles);
      // While version 2 is on its way in, the maker takes the item out and adds version 1 back without following
      const slow = jest.spyOn(fakeFiles, 'put').mockImplementationOnce(async (...args: Parameters<typeof put>) => {
        await put(...args);
        await withdrawTeamCopy(item.id, personOf('maker'), ctx());
        await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 1 }, ctx());
      });
      expect(await refused(followTeamCopy(item.id, personOf('maker'), undefined, ctx()))).toBe('stale_version');
      slow.mockRestore();
      expect((await prisma.libraryItem.findUnique({ where: { id: item.id }, select: { followsSince: true } }))?.followsSince).toBeNull();
      expect(await versions(item.id)).toEqual([1]);
    });

    test('a version published while a following item is on its way in is taken all the same, also on an add back', async () => {
      const source = await makeArtifact('maker', { versions: 3, openScope: 'link' });
      await published(source.id, 1);
      const put = fakeFiles.put.bind(fakeFiles);
      // The publish finds no item yet: the add has not been written
      const during = (version: number) =>
        jest.spyOn(fakeFiles, 'put').mockImplementationOnce(async (...args: Parameters<typeof put>) => {
          await put(...args);
          expect(await publish(source.id, version)).toEqual([]);
        });
      const answered = () => addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 1, follow: true }, ctx());
      const slow = during(2);
      const first = await answered();
      slow.mockRestore();
      const item = first.item;
      expect(await versions(item.id)).toEqual([1, 2]);
      // The answer is what the Library holds now, not what the add wrote before it caught up
      expect([first.item.latestVersion, first.version.number, first.version.sourceVersion]).toEqual([2, 2, 2]);
      await withdrawTeamCopy(item.id, personOf('maker'), ctx());
      await published(source.id, 2);
      const again = during(3);
      const back = await answered();
      again.mockRestore();
      expect(await versions(item.id)).toEqual([1, 2, 1, 3]);
      expect([back.item.latestVersion, back.version.number, back.version.sourceVersion, back.item.withdrawn]).toEqual([4, 4, 3, false]);
    });

    test('a catch-up that fails leaves the add standing, answered as the Library holds it', async () => {
      const source = await makeArtifact('maker', { versions: 2, openScope: 'link' });
      await published(source.id, 1);
      const put = fakeFiles.put.bind(fakeFiles);
      const slow = jest
        .spyOn(fakeFiles, 'put')
        .mockImplementationOnce(async (...args: Parameters<typeof put>) => {
          await put(...args);
          expect(await publish(source.id, 2)).toEqual([]);
        })
        // The catch-up's own upload
        .mockRejectedValueOnce(new Error('the bucket is away'));
      const added = await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 1, follow: true }, ctx());
      slow.mockRestore();
      expect(await versions(added.item.id)).toEqual([1]);
      expect([added.item.latestVersion, added.version.number]).toEqual([1, 1]);
    });

    test('adding back a newer version at the version limit is not offered; the version it holds still is', async () => {
      const source = await makeArtifact('maker', { versions: 2 });
      const item = await add('maker', source.id, 1, false);
      await withdrawTeamCopy(item.id, personOf('maker'), ctx());
      const limit = jest.spyOn(prisma.appSetting, 'findUnique').mockResolvedValue({ key: 'bot-limits', value: { artifacts: { versions: 1 } } } as never);
      const check = (version: number) => checkTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version }, ctx());
      try {
        expect(await check(2)).toMatchObject({ action: 'none', reason: 'too_many_versions' });
        expect(await check(1)).toMatchObject({ action: 'add' });
      } finally {
        limit.mockRestore();
      }
    });

    test('a removal by Universe that lands while an item is being added back keeps it out', async () => {
      const source = await makeArtifact('maker', { versions: 1 });
      const item = await add('maker', source.id);
      // A second copy of the very same page
      const twin = await makeArtifact('maker');
      const keyOf = async (artifactId: string) => (await prisma.artifactVersion.findUniqueOrThrow({ where: { artifactId_number: { artifactId, number: 1 } } })).fileKey;
      await fakeFiles.put(await keyOf(twin.id), await fakeFiles.get(await keyOf(source.id)), 'text/html');
      const other = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: twin.id }, ctx())).item;
      await withdrawTeamCopy(item.id, personOf('maker'), ctx());
      const real = prisma.$transaction.bind(prisma) as unknown as (...args: unknown[]) => Promise<unknown>;
      // The removal of the same page commits after the first look and before the write
      const between = jest.spyOn(prisma, '$transaction').mockImplementationOnce((async (...args: unknown[]) => {
        await removeForUniverse(other.id, people.root.id, 'Not allowed here', ctx());
        return real(...args);
      }) as never);
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 1 }, ctx()))).toBe('removed_by_universe');
      between.mockRestore();
      expect((await prisma.libraryItem.findUnique({ where: { id: item.id }, select: { withdrawnAt: true } }))?.withdrawnAt).not.toBeNull();
    });

    test('a publish beaten to the write by another one goes again', async () => {
      const source = await makeArtifact('maker', { versions: 3 });
      const item = await add('maker', source.id);
      const put = fakeFiles.put.bind(fakeFiles);
      const other = jest.spyOn(fakeFiles, 'put').mockImplementationOnce(async (...args: Parameters<typeof put>) => {
        await put(...args);
        await updateTeamCopy({ itemId: item.id, person: personOf('maker'), version: 2 }, ctx());
      });
      expect(await publish(source.id, 3)).toMatchObject([{ result: 'updated' }]);
      other.mockRestore();
      expect(await versions(item.id)).toEqual([1, 2, 3]);
    });

    test('what its maker took out stays theirs alone to put back, also once their account is gone', async () => {
      const source = await makeArtifact('maker', { versions: 1 });
      const item = await add('maker', source.id);
      await withdrawTeamCopy(item.id, personOf('maker'), ctx());
      // What deleting the account does to these two
      await prisma.libraryItem.update({ where: { id: item.id }, data: { addedById: null, withdrawnById: null } });
      expect(await refused(restoreTeamCopy(item.id, personOf('owner'), ctx()))).toBe('removed_by_maker');
    });

    test('what the team withdrew is not the maker’s to bring back', async () => {
      const source = await makeArtifact('maker', { versions: 2 });
      const item = await add('maker', source.id);
      await withdrawTeamCopy(item.id, personOf('owner'), ctx());
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 2 }, ctx()))).toBe('already_in_library');
    });
  });

  describe('add team copy', () => {
    test('copies ONE exact version into files of its own, credited to the person who added it; nothing else is carried', async () => {
      const source = await makeArtifact('maker', { versions: 3, media: true });
      await prisma.artifact.update({ where: { id: source.id }, data: { openScope: 'link', publishedVersion: 3 } });
      const added = await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 2 }, ctx());
      expect(added.item).toMatchObject({ universeId: universes.a, kind: 'page', makerName: 'Brick', addedByName: 'maker', latestVersion: 1, withdrawn: false });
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
      const orphan = await makeOrphanCopy('maker');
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
      const down = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('the database is down') as never);
      try {
        await expect(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).rejects.toThrow('the database is down');
      } finally {
        down.mockRestore();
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
        expect(await refused(updateLatest({ itemId, person }, ctx()))).toBe('not_found');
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
      // The words are the Library's own: it is nobody's "owner" there
      await expect(serveLibraryFile(request(token, 1, 'index.html'), ctx())).rejects.toMatchObject({ message: 'This page opens only where you opened it.' });
      expect((await serveLibraryFile(request(token, 1, 'index.html', { cookies: cookie }), ctx())).status).toBe(200);
      // The media, now, and only as bytes asked for; never kept by a cache
      const song = await serveLibraryFile(request(token, 1, 'song.mp3', { range: 'bytes=2-4' }), ctx());
      expect(song.status).toBe(206);
      expect(song.headers['Cache-Control']).toBe('private, no-store');
      expect(song.headers['Content-Range']).toBe('bytes 2-4/10');
      // An address pasted into a browser tab asks for a document: not for media either
      expect(await refused(serveLibraryFile(request(token, 1, 'song.mp3', { fetchDest: 'document' }), ctx()))).toBe('frame_only');
      expect(await refused(serveLibraryFile(request(token, 1, 'other.mp3'), ctx()))).toBe('not_found');
      expect(await refused(serveLibraryFile(request(token, 2, 'index.html'), ctx()))).toBe('not_found');
      expect(await refused(serveLibraryFile(request('x'.repeat(43), 1, 'index.html'), ctx()))).toBe('not_found');
      expect(await refused(serveLibraryFile(request('short', 1, 'index.html'), ctx()))).toBe('not_found');
    });

    test('an address that ran out opens nothing', async () => {
      const opened = await openTeamCopy(itemId, personOf('member'), null, ctx());
      const token = tokenOf(opened.version.url as string);
      // Read from the address's own expiry, not from a guess at the setting (ARTIFACT_LIBRARY_PASS_MINUTES): open at the last moment, closed at the moment itself
      const expires = new Date(opened.version.urlExpiresAt as string).getTime();
      expect((await serveLibraryFile(request(token, 1, 'index.html'), { files: fakeFiles, now: new Date(expires - 1) })).status).toBe(200);
      expect(await refused(serveLibraryFile(request(token, 1, 'index.html'), { files: fakeFiles, now: new Date(expires) }))).toBe('not_found');
      expect(await refused(serveLibraryFile(request(token, 1, 'index.html'), { files: fakeFiles, now: new Date(expires + 60 * 60_000) }))).toBe('not_found');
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
      expect(opened.item).toMatchObject({ addedByName: who, makerName: 'Brick' });
      expect(await prisma.artifact.count({ where: { id: source.id } })).toBe(1);
      // They cannot update it any more (they are out), and nobody else can in their place
      expect(await refused(updateLatest({ itemId: item.id, person: personOf(who) }, ctx()))).toBe('not_found');
      expect(await refused(updateLatest({ itemId: item.id, person: personOf('owner') }, ctx()))).toBe('maker_only');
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
      expect((await updateLatest({ itemId: added.item.id, person: personOf('maker') }, ctx())).version.sourceVersion).toBe(3);
    });

    test('a preview is confirmed only if it is still the latest: the team version that was shown is checked, and nothing is written when it moved', async () => {
      const source = await makeArtifact('maker', { versions: 4 });
      const added = await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 1 }, ctx());
      const shown = await checkTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 2 }, ctx());
      expect(shown).toMatchObject({ action: 'update', teamVersion: 1 });
      // Another session moves the team copy on before the first one confirms
      await updateTeamCopy({ itemId: added.item.id, person: personOf('maker'), version: 3, teamVersion: 1 }, ctx());
      const before = [await prisma.libraryItemVersion.count({ where: { itemId: added.item.id } }), store.files.size];
      await expect(updateTeamCopy({ itemId: added.item.id, person: personOf('maker'), version: 2, teamVersion: shown.teamVersion }, ctx())).rejects.toMatchObject({ code: 'stale_version', status: 409, extra: { teamVersion: 2 } });
      expect([await prisma.libraryItemVersion.count({ where: { itemId: added.item.id } }), store.files.size]).toEqual(before);
      // Shown again, it goes through; and a call that names none keeps working as before
      await updateTeamCopy({ itemId: added.item.id, person: personOf('maker'), version: 4, teamVersion: 2 }, ctx());
      expect((await prisma.libraryItem.findUniqueOrThrow({ where: { id: added.item.id } })).latestVersion).toBe(3);
      await updateTeamCopy({ itemId: added.item.id, person: personOf('maker'), version: 2 }, ctx());
      expect((await prisma.libraryItem.findUniqueOrThrow({ where: { id: added.item.id } })).latestVersion).toBe(4);
    });

    test('only the person who gave it, from their own artifact; not an organizer, not another member', async () => {
      const source = await makeArtifact('maker', { versions: 2 });
      const added = await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 1 }, ctx());
      for (const who of ['member', 'editor', 'admin', 'owner']) {
        expect(await refused(updateLatest({ itemId: added.item.id, person: personOf(who) }, ctx()))).toBe('maker_only');
      }
      await prisma.artifact.delete({ where: { id: source.id } });
      expect(await refused(updateLatest({ itemId: added.item.id, person: personOf('maker') }, ctx()))).toBe('original_gone');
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

  describe('the daily record', () => {
    const receipts = (artifactId: string) => prisma.dailyPublication.findMany({
      where: { artifactId },
      orderBy: [{ succeededAt: 'asc' }],
      select: { action: true, destination: true, version: true, teamCopyVersion: true, teamId: true, personal: true, team: true, timeZone: true },
    });

    it('records a publish, a withdrawal, a team copy and its update, each with what it changed', async () => {
      await makeUniverse('record', 'owner');
      await join('record', 'maker');
      const source = await makeArtifact('maker', { versions: 2, openScope: 'link' });
      const viewer = { person: personOf('maker'), inChat: false, chat: { kind: 'nearby' as const, ref: 'bubble-1' } };
      await publishArtifact(source.id, viewer, { version: 1, timeZone: 'Asia/Kuwait' }, ctx());
      await publishArtifact(source.id, viewer, { version: 1, timeZone: 'Asia/Kuwait' }, ctx());
      await unpublishArtifact(source.id, viewer, ctx());
      const added = await addTeamCopy({ universeId: universes.record, person: personOf('maker'), artifactId: source.id, version: 1, timeZone: 'Not/AZone' }, ctx());
      await updateTeamCopy({ itemId: added.item.id, person: personOf('maker'), version: 2 }, ctx());
      await setSharing(source.id, viewer, { openScope: 'chat' }, ctx());
      const team = universes.record;
      expect(await receipts(source.id)).toEqual([
        { action: 'publish', destination: 'link', version: 1, teamCopyVersion: null, teamId: null, personal: true, team: false, timeZone: 'Asia/Kuwait' },
        { action: 'unpublish', destination: 'link', version: 1, teamCopyVersion: null, teamId: null, personal: false, team: false, timeZone: 'Asia/Kuwait' },
        // Version 1 was already shown by its link, so it counts for the team only
        { action: 'publish', destination: 'library', version: 1, teamCopyVersion: 1, teamId: team, personal: false, team: true, timeZone: 'Asia/Kuwait' },
        { action: 'publish', destination: 'library', version: 2, teamCopyVersion: 2, teamId: team, personal: true, team: true, timeZone: 'Asia/Kuwait' },
        // Nothing was published by then, so it names the latest version
        { action: 'share', destination: 'link', version: 2, teamCopyVersion: null, teamId: null, personal: false, team: false, timeZone: 'Asia/Kuwait' },
      ]);
    });
  });

  describe('the daily record counts one piece of work once', () => {
    const viewer = () => ({ person: personOf('maker'), inChat: false, chat: { kind: 'nearby' as const, ref: 'bubble-1' } });
    const day = (moment: string) => ({ files: fakeFiles, now: new Date(moment) });
    const credits = (ids: string[]) => prisma.dailyPublication.findMany({
      where: { artifactId: { in: ids }, action: 'publish' },
      orderBy: { succeededAt: 'asc' },
      select: { artifactId: true, personal: true, team: true },
    });
    const published = async (id: string, moment: string) => {
      await setSharing(id, viewer(), { openScope: 'link' }, day(moment));
      await publishArtifact(id, viewer(), {}, day(moment));
    };

    it('gives a copy made before either was public no day of its own, also after the original is deleted', async () => {
      await makeUniverse('copies', 'owner');
      await join('copies', 'maker');
      const original = await makeArtifact('maker', { openScope: 'link' });
      const early = (await copyArtifact(original.id, viewer(), 1, day('2026-12-01T08:00:00Z'))).artifact.id;
      const spare = (await copyArtifact(original.id, viewer(), 1, day('2026-12-01T08:00:00Z'))).artifact.id;
      await published(original.id, '2026-12-01T09:00:00Z');
      await published(early, '2026-12-02T09:00:00Z');
      await deleteArtifact(original.id, viewer(), day('2026-12-02T10:00:00Z'));
      await published(spare, '2026-12-03T09:00:00Z');
      expect(await credits([original.id, early, spare])).toEqual([
        { artifactId: original.id, personal: true, team: false },
        { artifactId: early, personal: false, team: false },
        { artifactId: spare, personal: false, team: false },
      ]);
    });

    it('gives a team no second day after the copy it was given from is deleted', async () => {
      await makeUniverse('gone', 'owner');
      await join('gone', 'maker');
      const source = await makeArtifact('maker', { openScope: 'link' });
      const copy = (await copyArtifact(source.id, viewer(), 1, ctx())).artifact.id;
      await addTeamCopy({ universeId: universes.gone, person: personOf('maker'), artifactId: copy, version: 1 }, ctx());
      // From before the record: only the Library revision says the team has had this work
      await prisma.dailyPublication.deleteMany({ where: { artifactId: copy } });
      await deleteArtifact(copy, viewer(), ctx());
      await addTeamCopy({ universeId: universes.gone, person: personOf('maker'), artifactId: source.id, version: 1 }, ctx());
      expect((await credits([source.id])).map((row) => [row.personal, row.team])).toEqual([[false, false]]);
    });

    it('still finds a team revision written without the identity, while the upgrade was rolling out', async () => {
      await makeUniverse('rolling', 'owner');
      await join('rolling', 'maker');
      const source = await makeArtifact('maker', { versions: 2 });
      const added = await addTeamCopy({ universeId: universes.rolling, person: personOf('maker'), artifactId: source.id, version: 1 }, ctx());
      await updateTeamCopy({ itemId: added.item.id, person: personOf('maker'), version: 2 }, ctx());
      await prisma.libraryItemVersion.updateMany({ where: { itemId: added.item.id }, data: { workId: null } });
      await prisma.dailyPublication.deleteMany({ where: { artifactId: source.id } });
      await updateTeamCopy({ itemId: added.item.id, person: personOf('maker'), version: 1 }, ctx());
      expect((await credits([source.id])).map((row) => [row.personal, row.team])).toEqual([[false, false]]);
    });

    it('gives a team one day for a page, its copy and its restored versions, also from before the record', async () => {
      await makeUniverse('once', 'owner');
      await join('once', 'maker');
      const source = await makeArtifact('maker', { openScope: 'link' });
      const added = await addTeamCopy({ universeId: universes.once, person: personOf('maker'), artifactId: source.id, version: 1 }, ctx());
      const copy = (await copyArtifact(source.id, viewer(), 1, ctx())).artifact.id;
      await addTeamCopy({ universeId: universes.once, person: personOf('maker'), artifactId: copy, version: 1 }, ctx());
      expect((await credits([source.id, copy])).map((row) => row.team)).toEqual([true, false]);
      // A team copy from before the record: the Library still holds it, the record does not
      await prisma.dailyPublication.deleteMany({ where: { artifactId: { in: [source.id, copy] } } });
      await setSharing(source.id, viewer(), { openScope: 'link' }, ctx());
      await prisma.artifact.update({ where: { id: source.id }, data: { latestVersion: 2 } });
      const first = await prisma.artifactVersion.findUniqueOrThrow({ where: { artifactId_number: { artifactId: source.id, number: 1 } } });
      await prisma.artifactVersion.create({ data: { artifactId: source.id, number: 2, title: 'Later', fileKey: first.fileKey, sizeBytes: first.sizeBytes, askedById: first.askedById } });
      await restoreVersion(source.id, 1, viewer(), ctx());
      await updateTeamCopy({ itemId: added.item.id, person: personOf('maker'), version: 3 }, ctx());
      expect(await credits([source.id])).toEqual([{ artifactId: source.id, personal: false, team: false }]);
    });
  });

  describe('the read-only check before Add or Update', () => {
    const check = (who: string, artifactId: string, version?: number | null, universe = 'a') => checkTeamCopy({ universeId: universes[universe], person: personOf(who), artifactId, version }, ctx());

    test('offers Add before there is a team copy, Update (naming the team copy) once there is one and this version is not it, and nothing when it is the current one; it writes nothing', async () => {
      const source = await makeArtifact('maker', { versions: 3 });
      const rows = async () => [await prisma.libraryItem.count(), await prisma.libraryItemVersion.count(), await prisma.libraryPendingFile.count(), store.files.size];
      const before = await rows();
      expect(await check('maker', source.id, 2)).toMatchObject({ action: 'add', version: 2, you: { add: true } });
      // Latest when left out, as for Add
      expect(await check('maker', source.id)).toMatchObject({ action: 'add', version: 3 });
      expect(await rows()).toEqual(before);

      const added = await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 1 }, ctx());
      const afterAdd = await rows();
      expect(await check('maker', source.id, 2)).toMatchObject({ action: 'update', version: 2, itemId: added.item.id, teamVersion: 1 });
      expect(await check('maker', source.id, 1)).toMatchObject({ action: 'none', reason: 'already_current', itemId: added.item.id, teamVersion: 1 });
      expect(await rows()).toEqual(afterAdd);

      // What it offers is what the write then does
      await updateTeamCopy({ itemId: added.item.id, person: personOf('maker'), version: 2 }, ctx());
      expect(await check('maker', source.id, 2)).toMatchObject({ action: 'none', reason: 'already_current', teamVersion: 2 });
      expect(await check('maker', source.id, 3)).toMatchObject({ action: 'update', itemId: added.item.id, teamVersion: 2 });
      // A version that is not there is the write's own 404
      expect(await refused(check('maker', source.id, 9))).toBe('version_not_found');
    });

    test('says why there is nothing to do where Add or Update would refuse: someone else’s work, someone else’s words, a withdrawn copy (not named), another person’s copy', async () => {
      const someoneElses = await makeArtifact('member');
      const copy = await makeArtifact('maker', { copiedFromId: someoneElses.id });
      expect(await check('maker', copy.id)).toMatchObject({ action: 'none', reason: 'no_authority' });
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: copy.id }, ctx()))).toBe('no_authority');

      const asked = await makeArtifact('maker', { versions: 2 });
      await prisma.artifactVersion.update({ where: { artifactId_number: { artifactId: asked.id, number: 2 } }, data: { askedById: people.member.id } });
      expect(await check('maker', asked.id, 1)).toMatchObject({ action: 'add' });
      expect(await check('maker', asked.id, 2)).toMatchObject({ action: 'none', reason: 'no_authority' });

      // Every version of the copy was asked for by them, yet it was copied from another person's artifact: still not theirs to give
      const theirOrigin = await makeArtifact('member');
      await prisma.artifactVersion.updateMany({ where: { artifactId: theirOrigin.id }, data: { askedById: people.maker.id } });
      const askedByThemCopy = await makeArtifact('maker', { copiedFromId: theirOrigin.id });
      expect(await check('maker', askedByThemCopy.id)).toMatchObject({ action: 'none', reason: 'no_authority' });
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: askedByThemCopy.id }, ctx()))).toBe('no_authority');

      // The team copy exists, and a later version holds someone else's words: Update is refused too, not offered
      const withWords = await makeArtifact('maker', { versions: 2 });
      const addedFirst = await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: withWords.id, version: 1 }, ctx());
      await prisma.artifactVersion.update({ where: { artifactId_number: { artifactId: withWords.id, number: 2 } }, data: { askedById: people.member.id } });
      expect(await check('maker', withWords.id, 2)).toMatchObject({ action: 'none', reason: 'no_authority', itemId: addedFirst.item.id });
      expect(await refused(updateTeamCopy({ itemId: addedFirst.item.id, person: personOf('maker'), version: 2 }, ctx()))).toBe('no_authority');

      const mine = await makeArtifact('maker', { versions: 2 });
      const added = await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: mine.id, version: 1 }, ctx());
      await prisma.libraryItem.update({ where: { id: added.item.id }, data: { addedById: people.member.id } });
      expect(await check('maker', mine.id, 2)).toMatchObject({ action: 'none', reason: 'maker_only' });
      expect((await check('maker', mine.id, 2)).itemId).toBeUndefined();
      await prisma.libraryItem.update({ where: { id: added.item.id }, data: { addedById: people.maker.id, withdrawnAt: new Date() } });
      const withdrawn = await check('maker', mine.id, 2);
      // Hidden from the list and from Update, so only "already there": no id, and Add says the same
      expect(withdrawn).toMatchObject({ action: 'none', reason: 'already_in_library' });
      expect(withdrawn.itemId).toBeUndefined();
      expect(withdrawn.teamVersion).toBeUndefined();
      const addAgain = await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: mine.id }, ctx()).catch((error: unknown) => error);
      expect(addAgain).toMatchObject({ code: 'already_in_library', status: 409 });
      expect((addAgain as ArtifactError).extra).toBeUndefined();
    });

    test('a guest is told to sign in, anyone outside the Library hears "not found", and an artifact that is not theirs is not there', async () => {
      const source = await makeArtifact('maker');
      expect(await refused(check('guest', source.id))).toBe('sign_in_required');
      expect(await refused(checkTeamCopy({ universeId: universes.a, person: { signedIn: false, identifier: null, name: null }, artifactId: source.id }, ctx()))).toBe('sign_in_required');
      for (const who of ['outsider', 'worldonly', 'otherowner']) expect(await refused(check(who, source.id))).toBe('not_found');
      // Another Universe they are in: the same artifact, the same read
      expect(await refused(check('maker', source.id, null, 'b'))).toBe('allowed');
      expect(await refused(check('otherowner', source.id, null, 'a'))).toBe('not_found');
      // Someone else's artifact, an expired one
      expect(await refused(check('member', source.id))).toBe('not_found');
      expect(await refused(check('maker', randomUUID()))).toBe('not_found');
    });

    test('a member who is banned or removed hears "not found" at once, like every other Library read', async () => {
      const source = await makeArtifact('second');
      expect(await check('second', source.id)).toMatchObject({ action: 'add' });
      const world = await prisma.world.findFirstOrThrow({ where: { universeId: universes.a } });
      const ban = await prisma.ban.create({ data: { userId: people.second.id, isActive: true, worldId: world.id } });
      try {
        expect(await refused(check('second', source.id))).toBe('not_found');
      } finally {
        await prisma.ban.delete({ where: { id: ban.id } });
      }
      expect(await check('second', source.id)).toMatchObject({ action: 'add' });
    });

    test('a full Library is told before Add, and the count stops at the limit instead of reading the whole Library', async () => {
      const source = await makeArtifact('maker');
      const count = jest.spyOn(prisma.libraryItem, 'count');
      try {
        expect(await check('maker', source.id)).toMatchObject({ action: 'add' });
        expect(count).toHaveBeenCalledWith(expect.objectContaining({ take: MAX_LIBRARY_ITEMS }));
        // At the limit the answer is the one Add would give
        count.mockResolvedValueOnce(MAX_LIBRARY_ITEMS);
        expect(await check('maker', source.id)).toMatchObject({ action: 'none', reason: 'library_full' });
      } finally {
        count.mockRestore();
      }
    });

    test('a settings read that fails is an error too, not "no version limit": Update is not offered on the recommended values', async () => {
      const source = await makeArtifact('maker', { versions: 3 });
      await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 1 }, ctx());
      const broken = jest.spyOn(prisma.appSetting, 'findUnique').mockRejectedValueOnce(new Error('settings unreadable'));
      try {
        await expect(check('maker', source.id, 2)).rejects.toThrow('settings unreadable');
      } finally {
        broken.mockRestore();
      }
      expect(await check('maker', source.id, 2)).toMatchObject({ action: 'update' });
    });

    test('a database that cannot answer is an error, never a quiet "nothing to do"', async () => {
      const source = await makeArtifact('maker');
      const broken = jest.spyOn(prisma.libraryItem, 'findUnique').mockRejectedValueOnce(new Error('connection lost'));
      try {
        await expect(check('maker', source.id)).rejects.toThrow('connection lost');
      } finally {
        broken.mockRestore();
      }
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

      // Withdrawing: its own action, for who manages the Library (and the maker of this one item, tested with following)
      for (const who of ['member', 'editor', 'admin', 'scopededitor']) {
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
      expect(await refused(updateLatest({ itemId: item.id, person: personOf('maker') }, ctx()))).toBe('not_found');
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
      const versions = await prisma.libraryItemVersion.findMany({ where: { itemId: item.id } });
      const keys = versions.flatMap((row) => [row.fileKey, ...(row.media as { key: string }[]).map((file) => file.key)]);
      expect(keys).toHaveLength(2);
      for (const key of keys) expect(store.files.has(key)).toBe(true);
      await createShelf({ universeId, person: personOf(who), name: 'Shelf' }, ctx());
      await prisma.universe.delete({ where: { id: universeId } });
      expect(await prisma.libraryItem.count({ where: { id: item.id } })).toBe(0);
      expect(await prisma.libraryItemVersion.count({ where: { itemId: item.id } })).toBe(0);
      expect(await prisma.libraryShelf.count({ where: { universeId } })).toBe(0);
      // The database listed every file for removal as the version rows went; the bucket is asked once the Universe is gone
      expect((await prisma.artifactRetiredFile.findMany({ where: { key: { in: keys } } })).map((row) => row.key).sort()).toEqual([...keys].sort());
      await retireLibraryFiles(ctx());
      for (const key of keys) expect(store.files.has(key)).toBe(false);
      expect(await prisma.artifactRetiredFile.count({ where: { key: { in: keys } } })).toBe(0);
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
      expect((await listTeamLibrary({ universeId: universes.a, person: personOf('member'), query: 'Brick' }, ctx())).items.length).toBeGreaterThan(0);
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
  describe('the second read of the PR: what others asked for, size, shelves, files, passes, routes', () => {
    const fresh = async (key: string, owner: string) => makeUniverse(key, owner);

    test('content someone else asked for is not the maker’s alone to give: any version up to the chosen one, a guest’s too', async () => {
      const source = await makeArtifact('maker', { versions: 3 });
      const asked = (number: number, by: string | null) => prisma.artifactVersion.updateMany({ where: { artifactId: source.id, number }, data: { askedById: by ? people[by].id : null } });
      // Version 2 was asked for by someone else in the chat: version 3, which builds on it, is refused, and so is version 2; version 1 is theirs
      await asked(2, 'member');
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx()))).toBe('no_authority');
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 2 }, ctx()))).toBe('no_authority');
      expect(await prisma.libraryItem.count({ where: { sourceArtifactId: source.id } })).toBe(0);
      // An unknown asker (a guest, or a version from before it was kept) counts as someone else
      await asked(2, 'maker');
      await asked(3, null);
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx()))).toBe('no_authority');
      // Version 1, asked for by the maker alone, can be added
      const added = await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 1 }, ctx());
      expect(added.version.sourceVersion).toBe(1);
      // Updating from a version someone else asked for is refused the same way, and from one the maker asked for is fine
      expect(await refused(updateLatest({ itemId: added.item.id, person: personOf('maker') }, ctx()))).toBe('no_authority');
      await asked(3, 'maker');
      expect((await updateLatest({ itemId: added.item.id, person: personOf('maker') }, ctx())).version.number).toBe(2);
    });

    test('a Library keeps a limited number of items: the one that does not fit is refused, nothing is stored, and the count is read under the lock', async () => {
      const source = await makeArtifact('maker');
      const before = store.files.size;
      const real = prisma.$transaction.bind(prisma) as (fn: (tx: Prisma.TransactionClient) => Promise<unknown>) => Promise<unknown>;
      const full = jest.spyOn(prisma, '$transaction').mockImplementationOnce(((fn: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
        real((tx) =>
          fn(
            new Proxy(tx, {
              get: (target, key) => (key === 'libraryItem' ? new Proxy(target.libraryItem, { get: (item, method) => (method === 'count' ? async () => MAX_LIBRARY_ITEMS : item[method as keyof typeof item]) }) : target[key as keyof typeof target]),
            }),
          ),
        )) as never);
      try {
        expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx()))).toBe('library_full');
      } finally {
        full.mockRestore();
      }
      expect(store.files.size).toBe(before);
      expect(await prisma.libraryItem.count({ where: { sourceArtifactId: source.id } })).toBe(0);
      // And it was only the count: the same add goes through
      expect((await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item.title).toBeTruthy();
    });

    test('an item has a limited number of versions: the update past it is refused', async () => {
      const source = await makeArtifact('maker', { versions: 2 });
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 1 }, ctx())).item;
      // The server's limit on versions (a super admin's setting) is 5 for this one read
      const most = 5;
      await prisma.libraryItem.update({ where: { id: item.id }, data: { latestVersion: most } });
      const limit = jest.spyOn(prisma.appSetting, 'findUnique').mockResolvedValue({ key: 'bot-limits', value: { artifacts: { versions: most } } } as never);
      try {
        expect(await refused(updateLatest({ itemId: item.id, person: personOf('maker') }, ctx()))).toBe('too_many_versions');
        await prisma.libraryItem.update({ where: { id: item.id }, data: { latestVersion: most - 1 } });
        expect((await updateLatest({ itemId: item.id, person: personOf('maker') }, ctx())).version.number).toBe(most);
      } finally {
        limit.mockRestore();
      }
    });

    test('an address a member opened lasts an hour, or what ARTIFACT_LIBRARY_PASS_MINUTES says, and only the newest few stay', async () => {
      const source = await makeArtifact('maker');
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      const now = new Date();
      // Whatever the machine running the tests has set, the default is what is measured first, and it is put back as it was
      const savedMinutes = process.env.ARTIFACT_LIBRARY_PASS_MINUTES;
      delete process.env.ARTIFACT_LIBRARY_PASS_MINUTES;
      let opened: Awaited<ReturnType<typeof openTeamCopy>>;
      try {
        opened = await openTeamCopy(item.id, personOf('member'), null, { files: fakeFiles, now });
        expect(new Date(opened.version.urlExpiresAt as string).getTime() - now.getTime()).toBe(60 * 60_000);
        process.env.ARTIFACT_LIBRARY_PASS_MINUTES = '5';
        const short = await openTeamCopy(item.id, personOf('member'), null, { files: fakeFiles, now });
        expect(new Date(short.version.urlExpiresAt as string).getTime() - now.getTime()).toBe(5 * 60_000);
      } finally {
        if (savedMinutes === undefined) delete process.env.ARTIFACT_LIBRARY_PASS_MINUTES;
        else process.env.ARTIFACT_LIBRARY_PASS_MINUTES = savedMinutes;
      }
      // Opening again and again (a retry loop) leaves a few open addresses, the newest of them, and nobody else's
      const first = tokenOf(opened.version.url as string);
      const tokens: string[] = [];
      for (let time = 0; time < MAX_OPEN_PASSES + 6; time++) tokens.push(tokenOf((await openTeamCopy(item.id, personOf('second'), null, ctx())).version.url as string));
      expect(await prisma.libraryPass.count({ where: { itemId: item.id, userId: people.second.id } })).toBe(MAX_OPEN_PASSES);
      expect((await servePassFile(request(tokens[tokens.length - 1], 1, 'index.html'), ctx())).status).toBe(200);
      expect(await refused(servePassFile(request(tokens[0], 1, 'index.html'), ctx()))).toBe('not_found');
      // Another member's address was not touched
      expect((await servePassFile(request(first, 1, 'index.html'), ctx())).status).toBe(200);
    });

    test('a member who was removed and joins again opens with an address they still hold, as the same person; never while out', async () => {
      const source = await makeArtifact('maker');
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      await makeUser(`back${tag}`);
      const who = `back${tag}`;
      await join('a', who);
      const token = tokenOf((await openTeamCopy(item.id, personOf(who), null, ctx())).version.url as string);
      const page = await servePassFile(request(token, 1, 'index.html'), ctx());
      expect(page.status).toBe(200);
      const cookie = /^(af_[^=]+=[^;]+)/.exec(page.headers['Set-Cookie'])?.[1] as string;
      await leaveUniverse(prisma, universes.a, people[who].id);
      expect(await refused(servePassFile(request(token, 1, 'index.html', { cookies: cookie }), ctx()))).toBe('not_found');
      await join('a', who);
      expect(await libraryAccess(universes.a, people[who].id)).not.toBeNull();
      expect((await servePassFile(request(token, 1, 'index.html', { cookies: cookie }), ctx())).status).toBe(200);
    });

    test('an Editor or Admin whose owner took every Places permission away no longer organizes; give one back and they do again', async () => {
      const role = await prisma.role.findFirstOrThrow({ where: { universeId: universes.a, key: 'editor' } });
      try {
        await prisma.role.update({ where: { id: role.id }, data: { permissions: flag('SEND_MESSAGES') } });
        expect(await libraryAccess(universes.a, people.editor.id)).toMatchObject({ organize: false, manage: false });
        await prisma.role.update({ where: { id: role.id }, data: { permissions: flag('EDIT_MAPS') } });
        expect(await libraryAccess(universes.a, people.editor.id)).toMatchObject({ organize: true, manage: false });
      } finally {
        await prisma.role.update({ where: { id: role.id }, data: { permissions: role.permissions } });
      }
    });

    test('collections: names are one name whatever the case, at the same moment too; the limit holds under a crowd', async () => {
      const universeId = await fresh('shelves', 'owner');
      const owner = personOf('owner');
      await createShelf({ universeId, person: owner, name: 'Onboarding' }, ctx());
      expect(await refused(createShelf({ universeId, person: owner, name: 'onboarding' }, ctx()))).toBe('shelf_name_taken');
      expect(await refused(createShelf({ universeId, person: owner, name: 'START HERE' }, ctx()))).toBe('shelf_name_taken');
      // The database itself keeps them apart, whatever the service did
      await expect(prisma.libraryShelf.create({ data: { universeId, name: 'ONBOARDING', nameKey: 'onboarding' } })).rejects.toMatchObject({ code: 'P2002' });
      // The same moment: one lands
      const raced = await Promise.all([createShelf({ universeId, person: owner, name: 'Race' }, ctx()), createShelf({ universeId, person: owner, name: 'race' }, ctx())].map((call) => refused(call)));
      expect(raced.sort()).toEqual(['allowed', 'shelf_name_taken']);
      // A shelf can change only the case of its own name
      const shelf = (await listShelves(universeId, owner, ctx())).shelves.find((row) => row.name === 'Onboarding') as { id: string };
      expect((await renameShelf({ shelfId: shelf.id, person: owner, name: 'ONBOARDING' }, ctx())).shelf.name).toBe('ONBOARDING');
      // Up to the limit, and a crowd at the limit gets exactly what fits
      const have = await prisma.libraryShelf.count({ where: { universeId, kind: 'collection' } });
      for (let number = have; number < MAX_SHELVES - 2; number++) await createShelf({ universeId, person: owner, name: `Shelf ${number}` }, ctx());
      const crowd = await Promise.all(Array.from({ length: 6 }, (_, number) => refused(createShelf({ universeId, person: owner, name: `Crowd ${number}` }, ctx()))));
      expect(crowd.filter((answer) => answer === 'allowed')).toHaveLength(2);
      expect(crowd.filter((answer) => answer === 'too_many_shelves')).toHaveLength(4);
      expect(await prisma.libraryShelf.count({ where: { universeId, kind: 'collection' } })).toBe(MAX_SHELVES);
    });

    test('a shelf shows a limited number of items: a crowd placing at the limit gets what fits, with positions that never repeat', async () => {
      const universeId = await fresh('crowd', 'owner');
      const owner = personOf('owner');
      const shelf = (await createShelf({ universeId, person: owner, name: 'Full' }, ctx())).shelf;
      const rows = Array.from({ length: MAX_SHELF_ITEMS + 5 }, (_, number) => ({ id: randomUUID(), universeId, title: `Item ${number}`, kind: 'page', makerBotId: 'bot-1', makerName: 'Brick', addedByName: 'maker', latestVersion: 1 }));
      await prisma.libraryItem.createMany({ data: rows });
      await prisma.libraryShelfItem.createMany({ data: rows.slice(0, MAX_SHELF_ITEMS - 2).map((row, position) => ({ shelfId: shelf.id, itemId: row.id, position })) });
      const crowd = await Promise.all(rows.slice(MAX_SHELF_ITEMS - 2, MAX_SHELF_ITEMS + 4).map((row) => refused(placeOnShelf({ shelfId: shelf.id, itemId: row.id, person: owner }, ctx()))));
      expect(crowd.filter((answer) => answer === 'allowed')).toHaveLength(2);
      expect(crowd.filter((answer) => answer === 'shelf_full')).toHaveLength(4);
      const placed = await prisma.libraryShelfItem.findMany({ where: { shelfId: shelf.id } });
      expect(placed).toHaveLength(MAX_SHELF_ITEMS);
      expect(new Set(placed.map((row) => row.position)).size).toBe(MAX_SHELF_ITEMS);
      // The same on the way in
      const source = await makeArtifact('owner');
      expect(await refused(addTeamCopy({ universeId, person: owner, artifactId: source.id, shelfId: shelf.id }, ctx()))).toBe('shelf_full');
      expect(await prisma.libraryItem.count({ where: { universeId, sourceArtifactId: source.id } })).toBe(0);
    });

    test('two adds of one artifact at the same moment: one lands, the other is told where it is, and one set of files is left', async () => {
      const source = await makeArtifact('maker');
      const before = store.files.size;
      const answers = await Promise.allSettled([1, 2].map(() => addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())));
      expect(answers.filter((answer) => answer.status === 'fulfilled')).toHaveLength(1);
      const lost = answers.find((answer) => answer.status === 'rejected') as PromiseRejectedResult;
      expect(lost.reason).toMatchObject({ code: 'already_in_library', extra: { itemId: expect.any(String) } });
      expect(store.files.size).toBe(before + 1);
    });

    test('deleted copies and Universes list their files in the database, and a bucket that is down leaves them listed for next time', async () => {
      const source = await makeArtifact('maker', { versions: 2, media: true });
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 1 }, ctx())).item;
      await updateLatest({ itemId: item.id, person: personOf('maker') }, ctx());
      const versions = await prisma.libraryItemVersion.findMany({ where: { itemId: item.id } });
      const keys = versions.flatMap((row) => [row.fileKey, ...(row.media as { key: string }[]).map((file) => file.key)]);
      expect(keys).toHaveLength(3);
      store.failRemove = true;
      await deleteTeamCopy(item.id, personOf('root'), ctx());
      store.failRemove = false;
      // The bucket was down: every file of every version is still listed, and still there
      expect(await prisma.artifactRetiredFile.count({ where: { key: { in: keys } } })).toBe(keys.length);
      for (const key of keys) expect(store.files.has(key)).toBe(true);
      await retireLibraryFiles(ctx());
      for (const key of keys) expect(store.files.has(key)).toBe(false);
      expect(await prisma.artifactRetiredFile.count({ where: { key: { in: keys } } })).toBe(0);
      // A delete that races an update still lists the version the update made: the list is made by the database at the delete
      const racing = (await addTeamCopy({ universeId: universes.a, person: personOf('second'), artifactId: (await makeArtifact('second', { versions: 2 })).id, version: 1 }, ctx())).item;
      await Promise.allSettled([updateLatest({ itemId: racing.id, person: personOf('second') }, ctx()), deleteTeamCopy(racing.id, personOf('root'), ctx())]);
      await retireLibraryFiles(ctx());
      expect(await prisma.libraryItem.count({ where: { id: racing.id } })).toBe(0);
      expect([...store.files.keys()].filter((key) => key.startsWith(`library/${universes.a}/${racing.id}/`))).toEqual([]);
    });

    test('a copy of someone else’s work is refused even when you asked for every version of it yourself (the authority rule alone, not the asker rule)', async () => {
      // Someone else's artifact, every version of which the copier asked for (a person asking another person's Brick, in a chat they share)
      const theirs = await makeArtifact('second', { versions: 2 });
      await prisma.artifactVersion.updateMany({ where: { artifactId: theirs.id }, data: { askedById: people.maker.id, askedByName: 'maker' } });
      const copy = await makeArtifact('maker', { versions: 2, copiedFromId: theirs.id });
      // Nothing is left for the asker rule to refuse: every version of the copy and of its origin was asked for by the copier
      expect(await prisma.artifactVersion.count({ where: { artifactId: { in: [copy.id, theirs.id] }, OR: [{ askedById: null }, { askedById: { not: people.maker.id } }] } })).toBe(0);
      const refusal = await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: copy.id }, ctx()).catch((error: unknown) => error);
      expect(refusal).toMatchObject({ code: 'no_authority' });
      // The words are the authority rule's (it is somebody else's work), not the asker rule's
      expect((refusal as Error).message).toContain('copy of someone else');
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: copy.id, version: 1 }, ctx()))).toBe('no_authority');
      expect(await prisma.libraryItem.count({ where: { sourceArtifactId: copy.id } })).toBe(0);
      // Their own artifact is refused too (not theirs), and the same chain with one more own link in between is refused the same way
      const link = await makeArtifact('maker', { copiedFromId: copy.id });
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: link.id }, ctx()))).toBe('no_authority');
    });

    test('a copy of your own artifact does not launder what someone else asked for: the whole chain counts, on add and on update', async () => {
      const original = await makeArtifact('maker', { versions: 2 });
      await prisma.artifactVersion.updateMany({ where: { artifactId: original.id, number: 1 }, data: { askedById: people.member.id } });
      // The artifact itself is refused, and so is its copy, which records the copier as the one who asked
      const copy = await makeArtifact('maker', { copiedFromId: original.id });
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: original.id }, ctx()))).toBe('no_authority');
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: copy.id }, ctx()))).toBe('no_authority');
      expect(await prisma.libraryItem.count({ where: { sourceArtifactId: { in: [original.id, copy.id] } } })).toBe(0);
      // A copy of something that was only ever yours goes in; so does one two copies deep
      const clean = await makeArtifact('maker');
      const first = await makeArtifact('maker', { copiedFromId: clean.id });
      const second = await makeArtifact('maker', { copiedFromId: first.id });
      const added = await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: second.id }, ctx());
      // Someone else's request reaches the origin later: the next update from the copy is refused
      await prisma.artifactVersion.updateMany({ where: { artifactId: clean.id }, data: { askedById: people.member.id } });
      await prisma.artifactVersion.create({ data: { artifactId: second.id, number: 2, title: 'v2', fileKey: `artifacts/${second.id}/v2-aaaa/index.html`, sizeBytes: 3, askedById: people.maker.id, askedByName: 'maker' } });
      await fakeFiles.put(`artifacts/${second.id}/v2-aaaa/index.html`, '<html>v2</html>', 'text/html');
      await prisma.artifact.update({ where: { id: second.id }, data: { latestVersion: 2 } });
      expect(await refused(updateLatest({ itemId: added.item.id, person: personOf('maker') }, ctx()))).toBe('no_authority');
      // A chain whose origin is gone cannot be shown to be yours
      const orphan = await makeOrphanCopy('maker');
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: orphan.id }, ctx()))).toBe('no_authority');
    });

    test('a crowd that waits past the transaction time is told the Library is busy, not given a server error', async () => {
      const source = await makeArtifact('maker');
      const filesBefore = store.files.size;
      const timedOut = new Prisma.PrismaClientKnownRequestError('Transaction already closed', { code: 'P2028', clientVersion: 'test' });
      const slow = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(timedOut as never);
      try {
        await expect(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).rejects.toMatchObject({ code: 'busy', status: 503 });
      } finally {
        slow.mockRestore();
      }
      expect(await prisma.libraryItem.count({ where: { sourceArtifactId: source.id } })).toBe(0);
      // The files that were being stored for it are removed again
      expect(store.files.size).toBe(filesBefore);
    });

    test('a write waits for the Library lock only so long, ends the wait in Postgres, and is told to try again; the next one goes through', async () => {
      const universeId = await fresh('busy', 'owner');
      const owner = personOf('owner');
      await listShelves(universeId, owner, ctx());
      let release: () => void = () => undefined;
      const hold = new Promise<void>((resolve) => (release = resolve));
      let held: () => void = () => undefined;
      const holding = new Promise<void>((resolve) => (held = resolve));
      // Someone else holds this Library's lock
      const holder = prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`library:${universeId}`}))`;
          held();
          await hold;
        },
        { timeout: 30_000 },
      );
      await holding;
      setLibraryLockWait(300);
      const started = Date.now();
      try {
        await expect(createShelf({ universeId, person: owner, name: 'Waiting' }, ctx())).rejects.toMatchObject({ code: 'busy', status: 503 });
        expect(Date.now() - started).toBeLessThan(5000);
        // It waited for the lock and no connection is left waiting: other statements run at once
        expect(await prisma.libraryShelf.count({ where: { universeId, name: 'Waiting' } })).toBe(0);
      } finally {
        setLibraryLockWait();
        release();
        await holder;
      }
      expect((await createShelf({ universeId, person: owner, name: 'Waiting' }, ctx())).shelf.name).toBe('Waiting');
      // The lock wait lived inside the transaction only: every connection of the pool still has the database's own setting
      const settings = await Promise.all(Array.from({ length: 12 }, () => prisma.$queryRaw<{ lock_timeout: string }[]>`SHOW lock_timeout`));
      expect(new Set(settings.map((rows) => rows[0].lock_timeout))).toEqual(new Set(['0']));
    });

    test('a write keeps the database’s own lock timeout for the rest of its work, and a timed-out write is reported before it is called busy', async () => {
      const universeId = await fresh('lockset', 'owner');
      const owner = personOf('owner');
      // The database (or role) already has a lock timeout of 7 s: here set on the write's own transaction before the Library takes over
      let inside = '';
      const real = prisma.$transaction.bind(prisma) as (fn: (tx: Prisma.TransactionClient) => Promise<unknown>, options?: unknown) => Promise<unknown>;
      const watch = jest.spyOn(prisma, '$transaction').mockImplementationOnce(((fn: (tx: Prisma.TransactionClient) => Promise<unknown>, options: unknown) =>
        real(async (tx) => {
          await tx.$executeRaw`SELECT set_config('lock_timeout', '7s', true)`;
          const answer = await fn(tx);
          inside = (await tx.$queryRaw<{ value: string }[]>`SELECT current_setting('lock_timeout') AS value`)[0].value;
          return answer;
        }, options)) as never);
      try {
        await createShelf({ universeId, person: owner, name: 'Kept' }, ctx());
      } finally {
        watch.mockRestore();
      }
      // After the lock was taken the setting is what it was before, not zero
      expect(inside).toBe('7s');
      const sentry = Sentry.captureException as jest.Mock;
      sentry.mockClear();
      resetLibraryBusyReport();
      const timedOut = new Prisma.PrismaClientKnownRequestError('closed', { code: 'P2028', clientVersion: 'test' });
      const slow = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(timedOut as never);
      try {
        await expect(createShelf({ universeId, person: owner, name: 'Reported' }, ctx())).rejects.toMatchObject({ code: 'busy' });
        expect(sentry).toHaveBeenCalledWith(timedOut, expect.objectContaining({ tags: expect.objectContaining({ area: 'library' }) }));
        // Prisma's own time-out is reported every time, under its own name: here it is the first report (the counter is fresh), and the next ones too
        expect(sentry.mock.calls[0][1]).toMatchObject({ fingerprint: ['library-transaction-timeout'] });
        for (let again = 0; again < 2; again++) {
          const more = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(timedOut as never);
          await expect(createShelf({ universeId, person: owner, name: `Reported own ${again}` }, ctx())).rejects.toMatchObject({ code: 'busy' });
          more.mockRestore();
        }
        expect(sentry).toHaveBeenCalledTimes(3);
        sentry.mockClear();
        // A crowd of lock timeouts is one report a minute, not hundreds: the first after a fresh start is sent, the rest of that minute are not, one a minute later is
        const lock = new Prisma.PrismaClientKnownRequestError('lock', { code: 'P2010', clientVersion: 'test', meta: { driverAdapterError: { cause: { code: '55P03' } } } });
        const clock = jest.spyOn(Date, 'now');
        const start = Date.now();
        resetLibraryBusyReport();
        for (const [again, at] of [start, start + 1000, start + 30_000, start + 61_000].entries()) {
          clock.mockReturnValue(at);
          const more = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(lock as never);
          await expect(createShelf({ universeId, person: owner, name: `Reported ${again}` }, ctx())).rejects.toMatchObject({ code: 'busy' });
          more.mockRestore();
        }
        clock.mockRestore();
        expect(sentry).toHaveBeenCalledTimes(2);
        expect(sentry.mock.calls[0][1]).toMatchObject({ fingerprint: ['library-busy'] });
      } finally {
        slow.mockRestore();
      }
    });

    test('a lock timeout is known by its Postgres code wherever the driver puts it, not by the words of the message', async () => {
      const universeId = await fresh('lockcode', 'owner');
      const owner = personOf('owner');
      const raw = (meta: Record<string, unknown>, message = 'the database said something in another language') => new Prisma.PrismaClientKnownRequestError(message, { code: 'P2010', clientVersion: 'test', meta });
      for (const meta of [{ code: '55P03' }, { driverAdapterError: { cause: { code: '55P03' } } }, { driverAdapterError: { cause: { originalCode: '55P03' } } }]) {
        const down = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(raw(meta) as never);
        try {
          await expect(createShelf({ universeId, person: owner, name: 'Code' }, ctx())).rejects.toMatchObject({ code: 'busy', status: 503 });
        } finally {
          down.mockRestore();
        }
      }
      // Another raw error, and the words alone, are not "busy"
      for (const meta of [{ code: '23505' }, { driverAdapterError: { cause: { code: '40001' } } }, {}]) {
        const down = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(raw(meta, 'canceling statement due to lock timeout') as never);
        try {
          await expect(createShelf({ universeId, person: owner, name: 'Code' }, ctx())).rejects.toMatchObject({ code: 'P2010' });
        } finally {
          down.mockRestore();
        }
      }
    });

    test('Library writes ask Prisma for room to queue and time to finish: 10 s and 20 s', async () => {
      const universeId = await fresh('timing', 'owner');
      const spy = jest.spyOn(prisma, '$transaction');
      try {
        await createShelf({ universeId, person: personOf('owner'), name: 'Timed' }, ctx());
        const options = spy.mock.calls.map((call) => call[1]).find((given) => given && typeof given === 'object');
        expect(options).toEqual({ timeout: LIBRARY_TRANSACTION_MS, maxWait: LIBRARY_QUEUE_MS });
        expect(LIBRARY_TRANSACTION_MS).toBe(20_000);
        expect(LIBRARY_QUEUE_MS).toBe(10_000);
      } finally {
        spy.mockRestore();
      }
    });

    test('on update the chain walk stops at a missing origin, a cycle and a chain too long to be anyone’s own', async () => {
      const mine = async (copiedFromId: string | null) => (await makeArtifact('maker', { copiedFromId: copiedFromId ?? undefined })).id;
      const itemFor = async (sourceId: string) => {
        const item = await prisma.libraryItem.create({
          data: { universeId: universes.a, title: 'Chain', kind: 'page', makerBotId: 'bot-1', makerName: 'Brick', addedById: people.maker.id, addedByName: 'maker', sourceArtifactId: sourceId, latestVersion: 1 },
        });
        return item.id;
      };
      // An origin that is gone
      const orphan = (await makeOrphanCopy('maker')).id;
      expect(await refused(updateLatest({ itemId: await itemFor(orphan), person: personOf('maker') }, ctx()))).toBe('no_authority');
      // A cycle of two
      const left = await mine(null);
      const right = await mine(left);
      await prisma.artifact.update({ where: { id: left }, data: { copiedFromId: right } });
      expect(await refused(updateLatest({ itemId: await itemFor(left), person: personOf('maker') }, ctx()))).toBe('no_authority');
      // Twelve copies deep, every one of them the maker's own: personal copies go that deep, so this is theirs to give (the limit is the one Universe follows everywhere, MAX_COPY_DEPTH)
      let tail = await mine(null);
      for (let depth = 0; depth < 12; depth++) tail = await mine(tail);
      expect(await refused(updateLatest({ itemId: await itemFor(tail), person: personOf('maker') }, ctx()))).not.toBe('no_authority');
      // One more than that limit is not shown to be theirs
      for (let depth = 12; depth < MAX_COPY_DEPTH + 2; depth++) tail = await mine(tail);
      expect(await refused(updateLatest({ itemId: await itemFor(tail), person: personOf('maker') }, ctx()))).toBe('no_authority');
      // A cycle of three is seen as one after about three looks, not after ten hops
      const a = await mine(null);
      const b = await mine(a);
      const c = await mine(b);
      await prisma.artifact.update({ where: { id: a }, data: { copiedFromId: c } });
      const looks = jest.spyOn(prisma.artifact, 'findUnique');
      try {
        expect(await refused(updateLatest({ itemId: await itemFor(a), person: personOf('maker') }, ctx()))).toBe('no_authority');
        expect(looks.mock.calls.length).toBeLessThanOrEqual(5);
      } finally {
        looks.mockRestore();
      }
      // And a short, clean chain is fine: the same call gets past the check (it stops later, at "already current")
      const origin = await mine(null);
      const clean = await mine(origin);
      expect(await refused(updateLatest({ itemId: await itemFor(clean), person: personOf('maker') }, ctx()))).not.toBe('no_authority');
    });

    test('deleting a team copy takes one batch from the shared list of files to remove, never the whole of it', async () => {
      const old = new Date(0);
      const queued = Array.from({ length: 600 }, (_, number) => ({ key: `queued/${tag}/${number}`, createdAt: old }));
      await prisma.artifactRetiredFile.createMany({ data: queued });
      const source = await makeArtifact('maker');
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      await deleteTeamCopy(item.id, personOf('root'), ctx());
      // One batch of 500 went, the rest waits for the next pass
      const left = await prisma.artifactRetiredFile.count({ where: { key: { startsWith: `queued/${tag}/` } } });
      expect(left).toBeGreaterThanOrEqual(100);
      expect(left).toBeLessThan(600);
      // The rest is taken away by its own prefix: another pass of the shared list would take rows that are not this test's
      await prisma.artifactRetiredFile.deleteMany({ where: { key: { startsWith: `queued/${tag}/` } } });
      expect(await prisma.artifactRetiredFile.count({ where: { key: { startsWith: `queued/${tag}/` } } })).toBe(0);
    });

    test('who withdrew is kept as a link that lets go when their account goes', async () => {
      const source = await makeArtifact('maker');
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      await withdrawTeamCopy(item.id, personOf('root'), ctx());
      expect((await prisma.libraryItem.findUniqueOrThrow({ where: { id: item.id } })).withdrawnById).toBe(people.root.id);
      await makeUser(`gonewd${tag}`);
      await prisma.libraryItem.update({ where: { id: item.id }, data: { withdrawnById: people[`gonewd${tag}`].id } });
      await prisma.user.delete({ where: { id: people[`gonewd${tag}`].id } });
      const after = await prisma.libraryItem.findUniqueOrThrow({ where: { id: item.id } });
      expect(after.withdrawnById).toBeNull();
      expect(after.withdrawnAt).not.toBeNull();
    });

    test('search finds what has % or _ in it, and nothing else', async () => {
      const source = await makeArtifact('maker');
      await prisma.artifactVersion.updateMany({ where: { artifactId: source.id }, data: { title: `50% off_now ${tag}` } });
      await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx());
      for (const query of ['50%', 'off_now', `50% off_now ${tag}`]) {
        const found = await listTeamLibrary({ universeId: universes.a, person: personOf('member'), query }, ctx());
        expect(found.items.map((row) => row.title)).toContain(`50% off_now ${tag}`);
      }
      // An underscore is not "any one letter"
      expect((await listTeamLibrary({ universeId: universes.a, person: personOf('member'), query: `off now ${tag}` }, ctx())).items).toEqual([]);
      expect((await listTeamLibrary({ universeId: universes.a, person: personOf('member'), query: `off_now ${tag}`.replace('_', 'x') }, ctx())).items).toEqual([]);
    });

    test('a race with a delete is a plain not found or a changed shelf, never a server error', async () => {
      const source = await makeArtifact('maker');
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      const known = (code: string) => new Prisma.PrismaClientKnownRequestError('gone', { code, clientVersion: 'test' });
      const open = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(known('P2003') as never);
      try {
        expect(await refused(openTeamCopy(item.id, personOf('member'), null, ctx()))).toBe('not_found');
      } finally {
        open.mockRestore();
      }
      const shelf = (await createShelf({ universeId: universes.a, person: personOf('owner'), name: `Race ${tag}` }, ctx())).shelf;
      await placeOnShelf({ shelfId: shelf.id, itemId: item.id, person: personOf('owner') }, ctx());
      const order = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(known('P2025') as never);
      try {
        expect(await refused(reorderShelf({ shelfId: shelf.id, itemIds: [item.id], person: personOf('owner') }, ctx()))).toBe('shelf_changed');
      } finally {
        order.mockRestore();
      }
    });
  });

  describe('the third read of the PR (CodeRabbit): lost answers, races, versions, shelves, retries, names', () => {
    const wrapTransaction = (after: (result: unknown) => unknown) => {
      const real = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
      return jest.spyOn(prisma, '$transaction').mockImplementationOnce(((...args: unknown[]) => real(...args).then(after)) as never);
    };
    const newKeys = (before: Set<string>) => [...store.files.keys()].filter((key) => !before.has(key));

    test('a write the database refused leaves its files to be removed; a bucket that will not remove them leaves them listed for the next pass', async () => {
      const source = await makeArtifact('maker', { media: true });
      const before = new Set(store.files.keys());
      const real = prisma.$transaction.bind(prisma) as (fn: (tx: Prisma.TransactionClient) => Promise<unknown>) => Promise<unknown>;
      const full = jest.spyOn(prisma, '$transaction').mockImplementationOnce(((fn: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
        real((tx) =>
          fn(
            new Proxy(tx, {
              get: (target, key) => (key === 'libraryItem' ? new Proxy(target.libraryItem, { get: (item, method) => (method === 'count' ? async () => MAX_LIBRARY_ITEMS : item[method as keyof typeof item]) }) : target[key as keyof typeof target]),
            }),
          ),
        )) as never);
      store.failRemove = true;
      try {
        expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx()))).toBe('library_full');
      } finally {
        store.failRemove = false;
        full.mockRestore();
      }
      const left = newKeys(before);
      expect(left).toHaveLength(2);
      // Nothing names them, and the bucket would not let go: they stay in the Library's own list (written before anything was stored), and the
      // pass that finds them due takes them
      expect(await prisma.libraryPendingFile.count({ where: { key: { in: left } } })).toBe(2);
      expect(await prisma.artifactRetiredFile.count({ where: { key: { in: left } } })).toBe(0);
      await retireLibraryFiles(ctx());
      for (const key of left) expect(store.files.has(key)).toBe(true);
      await retireLibraryFiles({ files: fakeFiles, now: new Date(Date.now() + UNKNOWN_OUTCOME_WAIT_MS + 60_000) });
      expect(await prisma.libraryPendingFile.count({ where: { key: { in: left } } })).toBe(0);
      for (const key of left) expect(store.files.has(key)).toBe(false);
    });

    test('a bucket that refuses to remove a deleted team copy’s file does not put that file’s address (or the bucket’s words) in the log, and the file stays listed', async () => {
      // A deleted team copy's file is listed by the database; the bucket names the first file it refused, and a team copy's key is the address of its file
      const key = `library/${universes.a}/${randomUUID()}/v1-${randomUUID().replace(/-/g, '')}/index.html`;
      await prisma.artifactRetiredFile.create({ data: { key } });
      const words = `The bucket would not remove 1 file(s), first: ${key}: AccessDenied`;
      const refusing = { ...fakeFiles, remove: jest.fn(async () => { throw new Error(words); }) };
      const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        await retireLibraryFiles({ files: refusing, now: new Date() });
        expect(refusing.remove).toHaveBeenCalledWith([key]);
        const text = logged.mock.calls.map((call) => call.map((part) => (part instanceof Error ? part.message : String(part))).join(' ')).join('\n');
        expect(logged).toHaveBeenCalled();
        expect(text).not.toContain(key);
        expect(text).not.toContain('library/');
        expect(text).not.toContain('AccessDenied');
        expect(text).not.toContain('would not remove');
        expect(text).toContain('1 file(s)');
      } finally {
        logged.mockRestore();
      }
      // Nothing was lost: it is still listed, and the next pass with a bucket that works takes it
      expect(await prisma.artifactRetiredFile.count({ where: { key } })).toBe(1);
      await retireLibraryFiles(ctx());
      expect(await prisma.artifactRetiredFile.count({ where: { key } })).toBe(0);
    });

    test('a write that landed but whose answer was lost keeps its files: the copy is there, a second add is told so, and it opens', async () => {
      const source = await makeArtifact('maker', { versions: 2 });
      const before = new Set(store.files.keys());
      const lost = wrapTransaction(() => {
        throw new Error('the connection dropped as the write ended');
      });
      try {
        await expect(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 1 }, ctx())).rejects.toThrow('the connection dropped');
      } finally {
        lost.mockRestore();
      }
      const item = await prisma.libraryItem.findFirstOrThrow({ where: { universeId: universes.a, sourceArtifactId: source.id } });
      expect(newKeys(before)).toHaveLength(1);
      expect(await prisma.artifactRetiredFile.count({ where: { key: { in: newKeys(before) } } })).toBe(0);
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx()))).toBe('already_in_library');
      const opened = await openTeamCopy(item.id, personOf('member'), null, ctx());
      expect((await servePassFile(request(tokenOf(opened.version.url as string), 1, 'index.html'), ctx())).status).toBe(200);
      // The same on an update
      const mid = new Set(store.files.keys());
      const lostUpdate = wrapTransaction(() => {
        throw new Error('the connection dropped again');
      });
      try {
        await expect(updateLatest({ itemId: item.id, person: personOf('maker') }, ctx())).rejects.toThrow('the connection dropped again');
      } finally {
        lostUpdate.mockRestore();
      }
      expect((await prisma.libraryItem.findUniqueOrThrow({ where: { id: item.id } })).latestVersion).toBe(2);
      expect(newKeys(mid)).toHaveLength(1);
      expect(await prisma.libraryItemVersion.count({ where: { fileKey: newKeys(mid)[0] } })).toBe(1);
    });

    test('a write whose outcome cannot be read keeps its files too, its media with its page: the list looks at them later and takes none that a version names', async () => {
      const source = await makeArtifact('maker', { media: true });
      const before = new Set(store.files.keys());
      const lost = wrapTransaction(() => {
        throw new Error('the connection dropped');
      });
      // The second ask of the database (is it named?) fails as well
      const unreadable = lost.mockRejectedValueOnce(new Error('and the database cannot say') as never);
      const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        await expect(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).rejects.toThrow('the connection dropped');
      } finally {
        lost.mockRestore();
        unreadable.mockRestore();
        logged.mockRestore();
      }
      const kept = newKeys(before);
      const page = kept.find((key) => key.endsWith('index.html')) as string;
      const song = kept.find((key) => key.endsWith('song.mp3')) as string;
      expect(kept).toHaveLength(2);
      expect(await prisma.libraryItemVersion.count({ where: { fileKey: page } })).toBe(1);
      for (const key of kept) expect(store.files.has(key)).toBe(true);
      // Both were listed (in the Library's own list, never the shared one) before anything was written, for later: a pass at this moment leaves them alone
      for (const key of kept) expect((await prisma.libraryPendingFile.findUniqueOrThrow({ where: { key } })).notBefore.getTime()).toBeGreaterThan(Date.now() + 30 * 60_000);
      expect(await prisma.artifactRetiredFile.count({ where: { key: { in: kept } } })).toBe(0);
      await retireLibraryFiles(ctx());
      for (const key of kept) expect(store.files.has(key)).toBe(true);
      // When their time comes the write is seen to have landed (a version names the page and lists the song): the listing goes, both files stay
      await retireLibraryFiles({ files: fakeFiles, now: new Date(Date.now() + UNKNOWN_OUTCOME_WAIT_MS + 60_000) });
      expect(await prisma.libraryPendingFile.count({ where: { key: { in: kept } } })).toBe(0);
      expect(store.files.has(page)).toBe(true);
      expect(store.files.has(song)).toBe(true);
    });

    test('a deleted version’s files go at the next pass even while a row of the Library’s own list still waits for them', async () => {
      const source = await makeArtifact('maker');
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      const row = await prisma.libraryItemVersion.findFirstOrThrow({ where: { itemId: item.id } });
      await prisma.libraryPendingFile.create({ data: { key: row.fileKey, notBefore: new Date(Date.now() + UNKNOWN_OUTCOME_WAIT_MS) } });
      // The copy is deleted by hand-written SQL, as a cascade would: the trigger lists the file in the shared list, due now
      await prisma.libraryItem.delete({ where: { id: item.id } });
      expect(await prisma.artifactRetiredFile.count({ where: { key: row.fileKey } })).toBe(1);
      await retireLibraryFiles(ctx());
      expect(store.files.has(row.fileKey)).toBe(false);
      expect(await prisma.artifactRetiredFile.count({ where: { key: row.fileKey } })).toBe(0);
      await prisma.libraryPendingFile.deleteMany({ where: { key: row.fileKey } });
    });

    test('files that cannot be listed first are never written: the add fails, nothing is in the bucket, and the log says nothing of any file', async () => {
      const source = await makeArtifact('maker', { media: true });
      const before = new Set(store.files.keys());
      const failing = jest.spyOn(prisma.libraryPendingFile, 'createMany').mockRejectedValueOnce(Object.assign(new Error('the list is not writable: library/secret-key'), { code: 'P2010' }) as never);
      const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      let lines: string[] = [];
      try {
        await expect(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).rejects.toThrow('the list is not writable');
        lines = logged.mock.calls.map((call) => call.map(String).join(' '));
      } finally {
        failing.mockRestore();
        logged.mockRestore();
      }
      expect(newKeys(before)).toEqual([]);
      expect(await prisma.libraryItem.count({ where: { sourceArtifactId: source.id } })).toBe(0);
      for (const line of lines) expect(line).not.toContain('secret-key');
      expect(lines.every((line) => !line.includes('library/'))).toBe(true);
    });

    test('a write that landed whose rows cannot be cleared is logged by a short tag and a code, never a key or an error text, and is not undone', async () => {
      const source = await makeArtifact('maker', { media: true });
      const before = new Set(store.files.keys());
      const failing = jest.spyOn(prisma.libraryPendingFile, 'deleteMany').mockRejectedValueOnce(Object.assign(new Error('cannot clear: library/secret-key'), { code: 'P2010' }) as never);
      const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      let lines: string[] = [];
      try {
        expect((await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item.title).toBeTruthy();
        lines = logged.mock.calls.map((call) => call.map(String).join(' '));
      } finally {
        failing.mockRestore();
        logged.mockRestore();
      }
      const kept = newKeys(before);
      expect(kept).toHaveLength(2);
      for (const key of kept) expect(store.files.has(key)).toBe(true);
      expect(lines.some((line) => line.includes('Could not clear the list of a team copy') && line.includes('P2010') && line.includes('file#'))).toBe(true);
      for (const key of kept) for (const line of lines) expect(line).not.toContain(key);
      for (const line of lines) expect(line).not.toContain('secret-key');
      // The rows stay, and the pass that finds them due sees that a version names the files: it drops the rows and removes nothing
      expect(await prisma.libraryPendingFile.count({ where: { key: { in: kept } } })).toBe(2);
      await retireLibraryFiles({ files: fakeFiles, now: new Date(Date.now() + UNKNOWN_OUTCOME_WAIT_MS + 60_000) });
      expect(await prisma.libraryPendingFile.count({ where: { key: { in: kept } } })).toBe(0);
      for (const key of kept) expect(store.files.has(key)).toBe(true);
    });

    test('the same when the write is known not to have landed and the bucket will not remove the files: they stay listed, with no log line that names them', async () => {
      const source = await makeArtifact('maker');
      const before = new Set(store.files.keys());
      store.failRemove = true;
      const down = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('the database refused it') as never);
      const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      let lines: string[] = [];
      try {
        await expect(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).rejects.toThrow('the database refused it');
        lines = logged.mock.calls.map((call) => call.map(String).join(' '));
      } finally {
        store.failRemove = false;
        down.mockRestore();
        logged.mockRestore();
      }
      const left = newKeys(before);
      expect(left).toHaveLength(1);
      for (const key of left) for (const line of lines) expect(line).not.toContain(key);
      expect(await prisma.libraryPendingFile.count({ where: { key: { in: left } } })).toBe(1);
      await retireLibraryFiles({ files: fakeFiles, now: new Date(Date.now() + UNKNOWN_OUTCOME_WAIT_MS + 60_000) });
      expect(store.files.has(left[0])).toBe(false);
    });

    test('files of a write nobody can tell about, when it did not land, are removed once their time comes', async () => {
      const source = await makeArtifact('maker', { media: true });
      const before = new Set(store.files.keys());
      const down = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('the database is down') as never).mockRejectedValueOnce(new Error('still down') as never);
      const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        await expect(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).rejects.toThrow('the database is down');
      } finally {
        down.mockRestore();
        logged.mockRestore();
      }
      const orphans = newKeys(before);
      expect(orphans).toHaveLength(2);
      expect(await prisma.libraryItem.count({ where: { sourceArtifactId: source.id } })).toBe(0);
      await retireLibraryFiles(ctx());
      for (const key of orphans) expect(store.files.has(key)).toBe(true);
      await retireLibraryFiles({ files: fakeFiles, now: new Date(Date.now() + UNKNOWN_OUTCOME_WAIT_MS + 60_000) });
      for (const key of orphans) expect(store.files.has(key)).toBe(false);
      expect(await prisma.libraryPendingFile.count({ where: { key: { in: orphans } } })).toBe(0);
    });

    test('the same drop before the commit ends, on an update: the update holds the Library lock too, so the check waits for it', async () => {
      const source = await makeArtifact('maker', { versions: 2 });
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 1 }, ctx())).item;
      const before = new Set(store.files.keys());
      const real = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let written!: () => void;
      const written$ = new Promise<void>((resolve) => (written = resolve));
      let running: Promise<unknown> = Promise.resolve();
      const dropped = jest.spyOn(prisma, '$transaction').mockImplementationOnce(((work: (tx: Prisma.TransactionClient) => Promise<unknown>, ...rest: unknown[]) => {
        running = real(async (tx: Prisma.TransactionClient) => {
          const made = await work(tx);
          written();
          await gate;
          return made;
        }, ...rest);
        return written$.then(() => Promise.reject(new Error('the connection dropped before the commit finished')));
      }) as never);
      const opening = setTimeout(release, 400);
      try {
        await expect(updateLatest({ itemId: item.id, person: personOf('maker') }, ctx())).rejects.toThrow('the connection dropped before the commit');
      } finally {
        dropped.mockRestore();
        clearTimeout(opening);
        release();
      }
      await running;
      const kept = newKeys(before);
      expect(kept).toHaveLength(1);
      expect((await prisma.libraryItem.findUniqueOrThrow({ where: { id: item.id } })).latestVersion).toBe(2);
      expect(await prisma.libraryItemVersion.count({ where: { itemId: item.id, fileKey: kept[0] } })).toBe(1);
      expect(store.files.has(kept[0])).toBe(true);
      expect(await prisma.artifactRetiredFile.count({ where: { key: kept[0] } })).toBe(0);
    });

    test('an update waits for the Library lock like every other write, and is told the Library is busy when the wait runs out', async () => {
      const universeId = await makeUniverse('updatelock', 'owner');
      await joinUniverse(prisma, { universeId, userId: people.maker.id, worlds: { allWorlds: true, worldIds: [] }, roles: [] });
      const source = await makeArtifact('maker', { versions: 2 });
      const item = (await addTeamCopy({ universeId, person: personOf('maker'), artifactId: source.id, version: 1 }, ctx())).item;
      let release: () => void = () => undefined;
      const hold = new Promise<void>((resolve) => (release = resolve));
      let held: () => void = () => undefined;
      const holding = new Promise<void>((resolve) => (held = resolve));
      const holder = prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`library:${universeId}`}))`;
          held();
          await hold;
        },
        { timeout: 30_000 },
      );
      await holding;
      setLibraryLockWait(300);
      const before = new Set(store.files.keys());
      try {
        await expect(updateLatest({ itemId: item.id, person: personOf('maker') }, ctx())).rejects.toMatchObject({ code: 'busy', status: 503 });
      } finally {
        setLibraryLockWait();
        release();
        await holder;
      }
      // The write never started, and the files it staged are gone
      expect(newKeys(before)).toEqual([]);
      expect((await updateLatest({ itemId: item.id, person: personOf('maker') }, ctx())).version.number).toBe(2);
    });

    test('the first lock timeout after a process starts is reported, not held back as if one had just been', async () => {
      let freshService!: typeof import('@/lib/library-service');
      let freshDb!: typeof import('@/lib/db');
      let freshSentry!: typeof import('@sentry/nextjs');
      let freshPrisma!: typeof import('@prisma/client');
      /* eslint-disable @typescript-eslint/no-require-imports -- a second copy of the modules is the point of the test */
      jest.isolateModules(() => {
        freshPrisma = require('@prisma/client');
        freshDb = require('@/lib/db');
        freshSentry = require('@sentry/nextjs');
        freshService = require('@/lib/library-service');
      });
      /* eslint-enable @typescript-eslint/no-require-imports */
      // Made by the same copy of the client the fresh module uses, or its checks would not know it
      const lock = new freshPrisma.Prisma.PrismaClientKnownRequestError('lock', { code: 'P2010', clientVersion: 'test', meta: { driverAdapterError: { cause: { code: '55P03' } } } });
      const sentry = freshSentry.captureException as jest.Mock;
      sentry.mockClear();
      const down = jest.spyOn(freshDb.prisma, '$transaction').mockRejectedValueOnce(lock as never);
      try {
        await expect(freshService.createShelf({ universeId: universes.a, person: personOf('owner'), name: `First ${tag}` }, ctx())).rejects.toMatchObject({ code: 'busy' });
      } finally {
        down.mockRestore();
        if (freshDb.prisma !== prisma) await freshDb.prisma.$disconnect();
      }
      expect(sentry).toHaveBeenCalledTimes(1);
      expect(sentry.mock.calls[0][1]).toMatchObject({ fingerprint: ['library-busy'] });
    });

    test('a connection that fails while the write is still committing is not taken for a write that did not land: the files stay, and the check waits for the write to end', async () => {
      const source = await makeArtifact('maker');
      const before = new Set(store.files.keys());
      const real = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let running: Promise<unknown> = Promise.resolve();
      let written!: () => void;
      const written$ = new Promise<void>((resolve) => (written = resolve));
      // The write runs on, holding its lock, and ends only when the gate opens; the caller is told that the connection dropped once the
      // write is done and only its commit is left
      const dropped = jest.spyOn(prisma, '$transaction').mockImplementationOnce(((work: (tx: Prisma.TransactionClient) => Promise<unknown>, ...rest: unknown[]) => {
        running = real(async (tx: Prisma.TransactionClient) => {
          const made = await work(tx);
          written();
          await gate;
          return made;
        }, ...rest);
        return written$.then(() => Promise.reject(new Error('the connection dropped before the commit finished')));
      }) as never);
      const opening = setTimeout(release, 400);
      try {
        await expect(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).rejects.toThrow('the connection dropped before the commit');
      } finally {
        dropped.mockRestore();
        clearTimeout(opening);
        release();
      }
      await running;
      // The write landed after the caller was told it had not: the copy is there and its files with it
      const item = await prisma.libraryItem.findFirstOrThrow({ where: { universeId: universes.a, sourceArtifactId: source.id } });
      const kept = newKeys(before);
      expect(kept).toHaveLength(1);
      expect(await prisma.libraryItemVersion.count({ where: { itemId: item.id, fileKey: kept[0] } })).toBe(1);
      expect(store.files.has(kept[0])).toBe(true);
      expect(await prisma.artifactRetiredFile.count({ where: { key: kept[0] } })).toBe(0);
    });

    test('an update answers with the item as its own write left it, not as a later write made it', async () => {
      const source = await makeArtifact('maker', { versions: 3 });
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 1 }, ctx())).item;
      const answer = await updateTeamCopy({ itemId: item.id, person: personOf('maker'), version: 2 }, ctx());
      expect(answer.item.latestVersion).toBe(2);
      expect(answer.version.number).toBe(2);
      expect(answer.item.title).toBe(answer.version.title);
    });

    test('an address is not made for an item that is being withdrawn at the same moment: the withdrawal clears every address, and the open that waited sees it', async () => {
      const source = await makeArtifact('maker');
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      let release!: () => void;
      let held!: () => void;
      const hold = new Promise<void>((resolve) => (release = resolve));
      const taken = new Promise<void>((resolve) => (held = resolve));
      // The withdrawal as it is made: the row first, the addresses after, in one transaction that is still open
      const withdrawing = prisma.$transaction(async (tx) => {
        await tx.libraryItem.update({ where: { id: item.id }, data: { withdrawnAt: new Date() } });
        held();
        await hold;
        await tx.libraryPass.deleteMany({ where: { itemId: item.id } });
      });
      await taken;
      const opening = refused(openTeamCopy(item.id, personOf('member'), null, ctx()));
      await new Promise((resolve) => setTimeout(resolve, 300));
      release();
      await withdrawing;
      expect(await opening).toBe('not_found');
      expect(await prisma.libraryPass.count({ where: { itemId: item.id } })).toBe(0);
      // Over and over, with the real withdrawal: no address survives it
      await restoreTeamCopy(item.id, personOf('owner'), ctx());
      for (let round = 0; round < 6; round++) {
        const settled = await Promise.allSettled([openTeamCopy(item.id, personOf('member'), null, ctx()), withdrawTeamCopy(item.id, personOf('owner'), ctx())]);
        expect(settled[1].status).toBe('fulfilled');
        expect(await prisma.libraryPass.count({ where: { itemId: item.id } })).toBe(0);
        if (settled[0].status === 'fulfilled') expect(await refused(serveLibraryFile(request(tokenOf(settled[0].value.version.url as string), 1, 'index.html'), ctx()))).toBe('not_found');
        await restoreTeamCopy(item.id, personOf('owner'), ctx());
      }
    });

    test('an address is for the one version it was made for: not for a version added since, not for the media of another', async () => {
      const source = await makeArtifact('maker', { versions: 2, media: true });
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 1 }, ctx())).item;
      await updateTeamCopy({ itemId: item.id, person: personOf('maker'), version: 2 }, ctx());
      const first = await openTeamCopy(item.id, personOf('member'), 1, ctx());
      const second = await openTeamCopy(item.id, personOf('member'), 2, ctx());
      const one = tokenOf(first.version.url as string);
      const two = tokenOf(second.version.url as string);
      expect((await prisma.libraryPass.findUniqueOrThrow({ where: { tokenHash: (await prisma.libraryPass.findMany({ where: { itemId: item.id, versionNumber: 1 } }))[0].tokenHash } })).versionNumber).toBe(1);
      expect(await prisma.libraryPass.count({ where: { itemId: item.id, userId: people.member.id, versionNumber: 2 } })).toBe(1);
      // The address for version 1 serves version 1 and nothing of version 2, whatever number is asked
      expect(await refused(serveLibraryFile(request(one, 2, 'index.html'), ctx()))).toBe('not_found');
      expect(await refused(serveLibraryFile(request(one, 2, 'song.mp3'), ctx()))).toBe('not_found');
      expect((await serveLibraryFile(request(one, 1, 'index.html'), ctx())).status).toBe(200);
      // And the other way round
      expect(await refused(serveLibraryFile(request(two, 1, 'index.html'), ctx()))).toBe('not_found');
      expect((await serveLibraryFile(request(two, 2, 'index.html'), ctx())).status).toBe(200);
    });

    test('a search is as long as the routes allow (200), not cut at 100: two titles that differ only after the 100th character are told apart', async () => {
      // A title is at most 120 characters, so these differ at 111 and later
      const shared = `Quarterly ${'planning '.repeat(13)}`.slice(0, 110);
      const ids: string[] = [];
      for (const ending of ['alpha', 'omega']) {
        const source = await makeArtifact('maker');
        await prisma.artifactVersion.updateMany({ where: { artifactId: source.id }, data: { title: `${shared}${ending}` } });
        ids.push((await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item.id);
      }
      const found = async (query: string) => (await listTeamLibrary({ universeId: universes.a, person: personOf('member'), query }, ctx())).items.map((row) => row.id);
      expect(shared.length).toBeGreaterThan(100);
      expect(await found(`${shared}alpha`)).toEqual([ids[0]]);
      expect(await found(`${shared}omega`)).toEqual([ids[1]]);
      expect((await found(shared.slice(0, 100))).sort()).toEqual([...ids].sort());
    });

    test('a database that fails while checking who you are is an error that is reported, not "no such shelf"; a stranger still gets "no such shelf"', async () => {
      const shelf = (await createShelf({ universeId: universes.a, person: personOf('owner'), name: `Failing ${tag}` }, ctx())).shelf;
      const down = jest.spyOn(prisma.ban, 'findFirst').mockRejectedValueOnce(new Error('the database is down') as never);
      try {
        await expect(renameShelf({ shelfId: shelf.id, person: personOf('owner'), name: 'Anything' }, ctx())).rejects.toThrow('the database is down');
      } finally {
        down.mockRestore();
      }
      expect(await refused(renameShelf({ shelfId: shelf.id, person: personOf('outsider'), name: 'Anything' }, ctx()))).toBe('shelf_not_found');
    });

    test('a collection deleted while it is renamed is "no such shelf"; deleting it twice is fine; Start here still stays', async () => {
      const shelf = (await createShelf({ universeId: universes.a, person: personOf('owner'), name: `Twice ${tag}` }, ctx())).shelf;
      // The shelf is deleted for real just as the rename's write starts (the write is inside the Library's transaction now)
      const original = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
      const racing = jest.spyOn(prisma, '$transaction').mockImplementationOnce((async (...args: unknown[]) => {
        await prisma.libraryShelf.deleteMany({ where: { id: shelf.id } });
        return original(...args);
      }) as never);
      try {
        expect(await refused(renameShelf({ shelfId: shelf.id, person: personOf('owner'), name: `Renamed ${tag}` }, ctx()))).toBe('shelf_not_found');
      } finally {
        racing.mockRestore();
      }
      const settled = await Promise.allSettled([deleteShelf({ shelfId: shelf.id, person: personOf('owner') }, ctx()), deleteShelf({ shelfId: shelf.id, person: personOf('admin') }, ctx())]);
      // The one that came second may find it gone before it looks (no such shelf) or after (done): never an error from the database
      for (const result of settled) {
        if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'shelf_not_found' });
      }
      expect(await prisma.libraryShelf.count({ where: { id: shelf.id } })).toBe(0);
      const start = (await listShelves(universes.a, personOf('owner'), ctx())).shelves.find((row) => row.kind === 'start_here') as { id: string };
      expect(await refused(deleteShelf({ shelfId: start.id, person: personOf('owner') }, ctx()))).toBe('shelf_fixed');
      expect(await prisma.libraryShelf.count({ where: { id: start.id } })).toBe(1);
      // A delete that finds the row gone after the shelf was read is a success
      const second = (await createShelf({ universeId: universes.a, person: personOf('owner'), name: `Gone ${tag}` }, ctx())).shelf;
      const real = prisma.libraryShelf.findUnique.bind(prisma.libraryShelf);
      const stale = jest.spyOn(prisma.libraryShelf, 'findUnique').mockImplementationOnce((async (args: never) => {
        const row = await real(args);
        await prisma.libraryShelf.delete({ where: { id: second.id } });
        return row;
      }) as never);
      try {
        expect(await deleteShelf({ shelfId: second.id, person: personOf('owner') }, ctx())).toEqual({ deleted: true });
      } finally {
        stale.mockRestore();
      }
    });

    test('putting a shelf in order is putting in order what the person was shown: an item that was withdrawn keeps its place after the rest', async () => {
      const shelf = (await createShelf({ universeId: universes.a, person: personOf('owner'), name: `Hidden ${tag}` }, ctx())).shelf;
      const ids: string[] = [];
      for (let n = 0; n < 3; n++) {
        const source = await makeArtifact('maker');
        const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
        await placeOnShelf({ shelfId: shelf.id, itemId: item.id, person: personOf('owner') }, ctx());
        ids.push(item.id);
      }
      await withdrawTeamCopy(ids[1], personOf('owner'), ctx());
      const order = async () => (await prisma.libraryShelfItem.findMany({ where: { shelfId: shelf.id }, orderBy: { position: 'asc' } })).map((row) => row.itemId);
      // An Editor sees two and orders those two; the withdrawn one is not theirs to name and goes last
      await reorderShelf({ shelfId: shelf.id, itemIds: [ids[2], ids[0]], person: personOf('editor') }, ctx());
      expect(await order()).toEqual([ids[2], ids[0], ids[1]]);
      // Naming the withdrawn one as well is a shelf they were not shown
      expect(await refused(reorderShelf({ shelfId: shelf.id, itemIds: [ids[0], ids[1], ids[2]], person: personOf('editor') }, ctx()))).toBe('shelf_changed');
      // Naming only some of what they see is too few
      expect(await refused(reorderShelf({ shelfId: shelf.id, itemIds: [ids[0]], person: personOf('editor') }, ctx()))).toBe('shelf_changed');
      // The owner, who can manage, may order all three, or the two they see
      await reorderShelf({ shelfId: shelf.id, itemIds: [ids[1], ids[0], ids[2]], person: personOf('owner') }, ctx());
      expect(await order()).toEqual([ids[1], ids[0], ids[2]]);
      await reorderShelf({ shelfId: shelf.id, itemIds: [ids[0], ids[2]], person: personOf('owner') }, ctx());
      expect(await order()).toEqual([ids[0], ids[2], ids[1]]);
    });

    test('an address that was tied to a browser is never given to another one, however soon it asks without the cookie', async () => {
      const saved = process.env.ARTIFACT_PASS_RETRY_SECONDS;
      delete process.env.ARTIFACT_PASS_RETRY_SECONDS;
      try {
        const source = await makeArtifact('maker');
        const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
        const token = tokenOf((await openTeamCopy(item.id, personOf('member'), null, ctx())).version.url as string);
        const page = await serveLibraryFile(request(token, 1, 'index.html'), ctx());
        const cookie = /^(af_[^=]+=[^;]+)/.exec(page.headers['Set-Cookie'])?.[1] as string;
        // The next request, a moment later, carries no cookie (a second browser, or the first one after its answer was lost): refused
        await expect(serveLibraryFile(request(token, 1, 'index.html'), ctx())).rejects.toMatchObject({ code: 'opened_elsewhere', message: 'This page opens only where you opened it.' });
        // The browser that holds the cookie still opens it
        expect((await serveLibraryFile(request(token, 1, 'index.html', { cookies: cookie }), ctx())).status).toBe(200);
      } finally {
        if (saved === undefined) delete process.env.ARTIFACT_PASS_RETRY_SECONDS;
        else process.env.ARTIFACT_PASS_RETRY_SECONDS = saved;
      }
    });

    test('a collection name that is longer once lower-cased is still a name: 31 letters whose lower case is 62 characters', async () => {
      const name = 'İ'.repeat(31);
      expect(name.toLowerCase().length).toBeGreaterThan(60);
      const made = (await createShelf({ universeId: universes.a, person: personOf('owner'), name }, ctx())).shelf;
      expect(made.name).toBe(name);
      expect(await refused(createShelf({ universeId: universes.a, person: personOf('owner'), name }, ctx()))).toBe('shelf_name_taken');
      expect((await renameShelf({ shelfId: made.id, person: personOf('owner'), name: name.slice(0, 20) }, ctx())).shelf.name).toHaveLength(20);
    });
  });

  describe('the routes', () => {
    const token = 'library-route-test-token';
    let savedToken: string | undefined;
    let bucket: jest.SpyInstance[] = [];
    beforeAll(() => {
      savedToken = process.env.ADMIN_API_TOKEN;
      process.env.ADMIN_API_TOKEN = token;
      // The routes use the real bucket client; here it is the in-memory one
      bucket = (['put', 'get', 'read', 'copy', 'remove'] as const).map((method) => jest.spyOn(artifactFiles, method).mockImplementation(((...args: unknown[]) => (fakeFiles[method] as (...call: unknown[]) => unknown)(...args)) as never));
    });
    afterAll(() => {
      for (const spy of bucket) spy.mockRestore();
      if (savedToken === undefined) delete process.env.ADMIN_API_TOKEN;
      else process.env.ADMIN_API_TOKEN = savedToken;
    });

    const call = async (handler: (request: NextRequest, context?: { params: Promise<Record<string, string>> }) => Promise<Response>, body: unknown, params: Record<string, string> = {}, auth: string | null = token) => {
      const response = await handler(
        new NextRequest('http://orbit.test/api/library', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) } }),
        { params: Promise.resolve(params) },
      );
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };

    test('a call without the game’s token is turned away before anything is read', async () => {
      const body = { universeId: universes.a, person: personOf('maker'), artifactId: 'x' };
      expect((await call(addRoute, body, {}, null)).status).toBe(401);
      expect((await call(addRoute, body, {}, 'wrong')).status).toBe(401);
      expect((await call(listRoute, { universeId: universes.a, person: personOf('maker') }, {}, null)).status).toBe(401);
    });

    test('a request that does not fit its shape is a 400', async () => {
      expect((await call(addRoute, { universeId: universes.a, person: { signedIn: true } })).status).toBe(400);
      expect((await call(addRoute, { universeId: universes.a, person: personOf('maker'), artifactId: 'x', extra: 1 })).status).toBe(400);
      expect((await call(listRoute, { person: personOf('maker') })).status).toBe(400);
    });

    test('the answers of the rules come out as their status and body: 404 for outsiders, 403 for what is not theirs, 409 with where it is', async () => {
      const source = await makeArtifact('maker');
      const mine = { universeId: universes.a, person: personOf('maker'), artifactId: source.id };
      const added = await call(addRoute, mine);
      expect(added.status).toBe(200);
      const itemId = (added.body.item as { id: string }).id;
      const again = await call(addRoute, mine);
      expect(again.status).toBe(409);
      expect(again.body).toMatchObject({ error: 'already_in_library', itemId });
      expect((await call(addRoute, { ...mine, person: personOf('outsider') })).status).toBe(404);
      const someoneElses = await makeArtifact('member');
      const refusedAdd = await call(addRoute, { ...mine, artifactId: someoneElses.id });
      expect(refusedAdd.status).toBe(404);
      const notYours = await makeArtifact('maker', { copiedFromId: someoneElses.id });
      expect((await call(addRoute, { ...mine, artifactId: notYours.id })).body).toMatchObject({ error: 'no_authority' });
      expect((await call(addRoute, { ...mine, artifactId: notYours.id })).status).toBe(403);
      // Open: a member 200 with an address, an outsider 404
      const opened = await call(openRoute, { person: personOf('member') }, { id: itemId });
      expect(opened.status).toBe(200);
      expect((opened.body.version as { url: string }).url).toContain('/af/');
      expect((await call(openRoute, { person: personOf('outsider') }, { id: itemId })).status).toBe(404);
      // Withdraw: a member is told it is not theirs to do; the owner can
      expect(await call(withdrawRoute, { person: personOf('member') }, { id: itemId })).toMatchObject({ status: 403, body: { error: 'manage_required' } });
      expect((await call(withdrawRoute, { person: personOf('owner') }, { id: itemId })).status).toBe(200);
      expect((await call(openRoute, { person: personOf('member') }, { id: itemId })).status).toBe(404);
      // Shelves
      expect((await call(createShelfRoute, { universeId: universes.a, person: personOf('member'), name: 'Nope' })).status).toBe(403);
      expect((await call(createShelfRoute, { universeId: universes.a, person: personOf('outsider'), name: 'Nope' })).status).toBe(404);
      expect((await call(createShelfRoute, { universeId: universes.a, person: personOf('owner'), name: `Route ${tag}` })).status).toBe(200);
    });

    test('the check route: 401 without the token, 400 for a shape that does not fit, and the same answers as the service', async () => {
      const source = await makeArtifact('maker', { versions: 2 });
      const body = { universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 1 };
      expect((await call(checkRoute, body, {}, null)).status).toBe(401);
      expect((await call(checkRoute, body, {}, 'wrong')).status).toBe(401);
      expect((await call(checkRoute, { ...body, extra: 1 })).status).toBe(400);
      expect((await call(checkRoute, { ...body, shelfId: 'x' })).status).toBe(400);
      expect(await call(checkRoute, body)).toMatchObject({ status: 200, body: { action: 'add', version: 1 } });
      const added = await call(addRoute, body);
      const itemId = (added.body.item as { id: string }).id;
      expect(await call(checkRoute, { ...body, version: 2 })).toMatchObject({ status: 200, body: { action: 'update', itemId, teamVersion: 1 } });
      // Update names the team version it was shown: still the latest it goes through, moved it is a 409 and nothing is written
      expect(await call(updateRoute, { person: personOf('maker'), version: 2, teamVersion: 5 }, { id: itemId })).toMatchObject({ status: 409, body: { error: 'stale_version' } });
      expect((await call(updateRoute, { person: personOf('maker'), version: 2, teamVersion: 'x' }, { id: itemId })).status).toBe(400);
      expect(await call(updateRoute, { person: personOf('maker'), version: 2, teamVersion: 1 }, { id: itemId })).toMatchObject({ status: 200 });
      expect((await call(checkRoute, { ...body, person: personOf('outsider') })).status).toBe(404);
      expect((await call(checkRoute, { ...body, person: personOf('guest') })).status).toBe(403);
    });

    test('deleting a Universe through its route takes its Library and lists every file for the bucket, which is asked after the rows are gone', async () => {
      await makeUser(`route${tag}`);
      const who = `route${tag}`;
      const universeId = await makeUniverse('d', who);
      const source = await makeArtifact(who, { media: true });
      const item = (await addTeamCopy({ universeId, person: personOf(who), artifactId: source.id }, ctx())).item;
      const versions = await prisma.libraryItemVersion.findMany({ where: { itemId: item.id } });
      const keys = versions.flatMap((row) => [row.fileKey, ...(row.media as { key: string }[]).map((file) => file.key)]);
      expect(keys).toHaveLength(2);
      const response = await deleteUniverseRoute(new NextRequest(`http://orbit.test/api/admin/universes/${universeId}`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } }), { params: Promise.resolve({ id: universeId }) });
      expect(response.status).toBe(200);
      expect(await prisma.libraryItem.count({ where: { universeId } })).toBe(0);
      // The rows went first (the keys were listed by the database as they did), then the bucket was asked, and nothing is left listed
      for (const key of keys) expect(store.files.has(key)).toBe(false);
      expect(await prisma.artifactRetiredFile.count({ where: { key: { in: keys } } })).toBe(0);
    });
  });

  describe('what CodeRabbit found on the head with the Opus fixes (554cee61)', () => {
    const newKeys = (before: Set<string>) => [...store.files.keys()].filter((key) => !before.has(key));

    test('A: files are listed in the Library’s own list BEFORE the first byte is written, and never in the list an older Orbit empties', async () => {
      const source = await makeArtifact('maker', { media: true });
      const during: { pending: number; shared: number }[] = [];
      const watching = {
        ...fakeFiles,
        async put(key: string, body: Parameters<typeof fakeFiles.put>[1], type: string) {
          during.push({ pending: await prisma.libraryPendingFile.count({ where: { key: { startsWith: `library/${universes.a}/` }, notBefore: { gt: new Date() } } }), shared: await prisma.artifactRetiredFile.count({ where: { key: { startsWith: `library/${universes.a}/` } } }) });
          return fakeFiles.put(key, body, type);
        },
      };
      const before = new Set(store.files.keys());
      const added = await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, { files: watching, now: new Date() });
      const keys = newKeys(before);
      expect(keys).toHaveLength(2);
      // At the first write the rows of the page and its song were there already (at least these two), and nothing was in the shared list
      expect(during.length).toBeGreaterThan(0);
      expect(during.every((one) => one.pending >= 2 && one.shared === 0)).toBe(true);
      // The write that landed took its rows away
      expect(await prisma.libraryPendingFile.count({ where: { key: { in: keys } } })).toBe(0);
      expect(added.item.id).toBeTruthy();
    });

    test('A: a process that dies after the files were stored and before the row was written leaves them listed, and the pass takes them when their time is up (an older Orbit’s emptying of the shared list never reaches them)', async () => {
      const source = await makeArtifact('maker', { media: true });
      const before = new Set(store.files.keys());
      // The process dies in the middle of the write: nothing after the files is ever run (no answer, no check, no removal)
      const dies = jest.spyOn(prisma, '$transaction').mockImplementationOnce((() => new Promise(() => undefined)) as never);
      const hung = addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx());
      hung.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 300));
      dies.mockRestore();
      const orphans = newKeys(before);
      expect(orphans).toHaveLength(2);
      // What an older Orbit does with the shared list: it removes every file listed there and forgets the rows. It cannot see these.
      const old = await prisma.artifactRetiredFile.findMany({ where: { key: { in: orphans } } });
      expect(old).toEqual([]);
      expect(await prisma.libraryPendingFile.count({ where: { key: { in: orphans } } })).toBe(2);
      for (const key of orphans) expect(store.files.has(key)).toBe(true);
      // Not before their time, then at it
      await retireLibraryFiles(ctx());
      for (const key of orphans) expect(store.files.has(key)).toBe(true);
      await retireLibraryFiles({ files: fakeFiles, now: new Date(Date.now() + UNKNOWN_OUTCOME_WAIT_MS + 60_000) });
      for (const key of orphans) expect(store.files.has(key)).toBe(false);
      expect(await prisma.libraryPendingFile.count({ where: { key: { in: orphans } } })).toBe(0);
    });

    test('B: the lookup of “does a version name this file” has an index for the page and one for the media, and the media list is the media of the version', async () => {
      const source = await makeArtifact('maker', { versions: 2, media: true });
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 1 }, ctx())).item;
      await updateTeamCopy({ itemId: item.id, person: personOf('maker'), version: 2 }, ctx());
      const rows = await prisma.libraryItemVersion.findMany({ where: { itemId: item.id } });
      expect(rows).toHaveLength(2);
      // The list the lookup reads is exactly the keys of `media`, for an add and for an update
      for (const row of rows) expect([...row.mediaKeys].sort()).toEqual((row.media as { key: string }[]).map((file) => file.key).sort());
      expect(rows.some((row) => row.mediaKeys.length === 1)).toBe(true);
      // With a sequential scan ruled out, both predicates are answered from their index
      const plans = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL enable_seqscan = off`;
        const page = await tx.$queryRaw<{ 'QUERY PLAN': string }[]>`EXPLAIN SELECT file_key FROM library_item_versions WHERE file_key = ANY(${['library/x/y/v1-z/index.html']}::text[])`;
        const song = await tx.$queryRaw<{ 'QUERY PLAN': string }[]>`EXPLAIN SELECT file FROM library_item_versions, unnest(media_keys) AS file WHERE media_keys && ${['library/x/y/v1-z/song.mp3']}::text[] AND file = ANY(${['library/x/y/v1-z/song.mp3']}::text[])`;
        return { page: page.map((row) => row['QUERY PLAN']).join('\n'), song: song.map((row) => row['QUERY PLAN']).join('\n') };
      });
      expect(plans.page).toContain('library_item_versions_file_key_idx');
      expect(plans.song).toContain('library_item_versions_media_keys_idx');
      const kinds = await prisma.$queryRaw<{ indexdef: string }[]>`SELECT indexdef FROM pg_indexes WHERE tablename = 'library_item_versions' AND indexname = 'library_item_versions_media_keys_idx'`;
      expect(kinds[0].indexdef).toContain('USING gin');
    });

    test('B: a pass of the list never removes a file a version names, and drops that file’s row (it is of no use while the file must stay), while a file nothing names goes', async () => {
      const source = await makeArtifact('maker', { media: true });
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      const row = await prisma.libraryItemVersion.findFirstOrThrow({ where: { itemId: item.id } });
      const gone = `queued/${tag}/gone-${randomUUID()}`;
      await prisma.artifactRetiredFile.createMany({ data: [{ key: row.fileKey }, { key: row.mediaKeys[0] }, { key: gone }] });
      await fakeFiles.put(gone, 'x', 'text/plain');
      await retireLibraryFiles(ctx());
      expect(store.files.has(gone)).toBe(false);
      expect(await prisma.artifactRetiredFile.count({ where: { key: gone } })).toBe(0);
      // Named by a version: not removed, and its row goes (it cannot sit at the front of the queue and stall it)
      expect(store.files.has(row.fileKey)).toBe(true);
      expect(store.files.has(row.mediaKeys[0])).toBe(true);
      expect(await prisma.artifactRetiredFile.count({ where: { key: { in: [row.fileKey, row.mediaKeys[0]] } } })).toBe(0);
      // The copy is deleted afterwards: the trigger lists the file again, and the next pass removes it
      await prisma.libraryItem.delete({ where: { id: item.id } });
      expect(await prisma.artifactRetiredFile.count({ where: { key: row.fileKey } })).toBe(1);
      await retireLibraryFiles(ctx());
      expect(store.files.has(row.fileKey)).toBe(false);
      expect(await prisma.artifactRetiredFile.count({ where: { key: row.fileKey } })).toBe(0);
    });

    test('I2: a row of the list whose version was deleted a moment ago (its row renewed by the trigger) is not dropped by the statement that drops the rows of named files', async () => {
      const source = await makeArtifact('maker');
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      const row = await prisma.libraryItemVersion.findFirstOrThrow({ where: { itemId: item.id } });
      // The pass read the key as named, then the copy was deleted: the key is listed again by the trigger
      await prisma.libraryItem.delete({ where: { id: item.id } });
      expect(await prisma.artifactRetiredFile.count({ where: { key: row.fileKey } })).toBe(1);
      const { forgetNamedRows } = await import('@/lib/artifact-service');
      await forgetNamedRows([row.fileKey]);
      expect(await prisma.artifactRetiredFile.count({ where: { key: row.fileKey } })).toBe(1);
      await retireLibraryFiles(ctx());
      expect(store.files.has(row.fileKey)).toBe(false);
    });

    test('L1: however large ARTIFACT_LIBRARY_PASS_MINUTES is set, an opened address lasts no more than a day; nonsense falls back to the hour', () => {
      const saved = process.env.ARTIFACT_LIBRARY_PASS_MINUTES;
      try {
        for (const [value, minutes] of [['1440', 1440], ['1441', 1440], ['525600', 1440], ['120', 120], ['0', 60], ['abc', 60], ['', 60]] as const) {
          process.env.ARTIFACT_LIBRARY_PASS_MINUTES = value;
          expect(libraryPassLifeMs()).toBe(minutes * 60_000);
        }
      } finally {
        if (saved === undefined) delete process.env.ARTIFACT_LIBRARY_PASS_MINUTES;
        else process.env.ARTIFACT_LIBRARY_PASS_MINUTES = saved;
      }
    });

    test('L2: a team copy whose uploads took almost the whole wait of its listed files is turned away and its files are removed, never written after a pass may have taken them; a slower-than-usual one that is still in time lands', async () => {
      const real = Date.now.bind(Date);
      let jump = 0;
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => real() + jump);
      const slow = (by: number) => ({ files: { ...fakeFiles, put: async (...args: Parameters<typeof fakeFiles.put>) => { jump = by; return fakeFiles.put(...args); } }, now: new Date() });
      try {
        const late = await makeArtifact('maker', { media: true });
        const before = new Set(store.files.keys());
        // The uploads settled after more than the wait less the room left for the write
        await expect(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: late.id }, slow(UNKNOWN_OUTCOME_WAIT_MS - WRITE_ROOM_MS + 1_000))).rejects.toMatchObject({ code: 'too_slow' });
        expect(newKeys(before)).toEqual([]);
        expect(await prisma.libraryItem.count({ where: { sourceArtifactId: late.id } })).toBe(0);
        expect(await prisma.libraryPendingFile.count({ where: { key: { startsWith: `library/${universes.a}/` } } })).toBe(0);
        // Half the wait is still in time
        jump = 0;
        const inTime = await makeArtifact('maker');
        expect((await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: inTime.id }, slow(UNKNOWN_OUTCOME_WAIT_MS / 2))).item.title).toBeTruthy();
      } finally {
        clock.mockRestore();
      }
    });

    test('C: a chain of personal copies as deep as personal copies go is theirs to give, on add, and one past the limit of the whole Universe is not', async () => {
      let tail = (await makeArtifact('maker')).id;
      for (let depth = 0; depth < 12; depth++) tail = (await makeArtifact('maker', { copiedFromId: tail })).id;
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: tail }, ctx()))).toBe('allowed');
      for (let depth = 12; depth < MAX_COPY_DEPTH + 2; depth++) tail = (await makeArtifact('maker', { copiedFromId: tail })).id;
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: tail }, ctx()))).toBe('no_authority');
    });

    test('C: an update names its version: the route turns away one that does not, and the service brings in exactly that version, not whatever is newest by then', async () => {
      const source = await makeArtifact('maker', { versions: 3 });
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id, version: 1 }, ctx())).item;
      for (const body of [{ person: personOf('maker') }, { person: personOf('maker'), version: null }, { person: personOf('maker'), version: 0 }]) {
        const response = await updateRoute(new NextRequest('http://orbit.test/api/library/items/x/update', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.ADMIN_API_TOKEN}` } }), { params: Promise.resolve({ id: item.id }) });
        expect(response.status).toBe(400);
      }
      expect(await prisma.libraryItemVersion.count({ where: { itemId: item.id } })).toBe(1);
      // Version 3 exists, and the person was looking at version 2
      const made = await updateTeamCopy({ itemId: item.id, person: personOf('maker'), version: 2 }, ctx());
      expect(made.version.sourceVersion).toBe(2);
    });

    test('C: opening the same item again and again at the same moment never leaves more than the newest few addresses valid', async () => {
      const source = await makeArtifact('maker');
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      const later = new Date(Date.now() + 3_600_000);
      for (let index = 0; index < MAX_OPEN_PASSES - 1; index++) {
        await prisma.libraryPass.create({ data: { tokenHash: `h-${tag}-${index}-${randomUUID()}`, itemId: item.id, userId: people.member.id, versionNumber: 1, expiresAt: later } });
      }
      await Promise.all(Array.from({ length: 5 }, () => openTeamCopy(item.id, personOf('member'), null, ctx())));
      expect(await prisma.libraryPass.count({ where: { itemId: item.id, userId: people.member.id } })).toBeLessThanOrEqual(MAX_OPEN_PASSES);
      // Opening one more settles at the same number
      await openTeamCopy(item.id, personOf('member'), null, ctx());
      expect(await prisma.libraryPass.count({ where: { itemId: item.id, userId: people.member.id } })).toBe(MAX_OPEN_PASSES);
    });

    test('C: a withdrawal answers with what it did, though a restore (or a delete) comes right after it', async () => {
      const source = await makeArtifact('maker');
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      const real = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
      // The restore commits between the withdrawal's commit and the moment its answer would be read
      const racing = jest.spyOn(prisma, '$transaction').mockImplementationOnce(((...args: unknown[]) => real(...args).then(async (done) => {
        await restoreTeamCopy(item.id, personOf('owner'), ctx());
        return done;
      })) as never);
      let withdrawn: boolean | null = null;
      try {
        withdrawn = (await withdrawTeamCopy(item.id, personOf('owner'), ctx())).item.withdrawn;
      } finally {
        racing.mockRestore();
      }
      expect(withdrawn).toBe(true);
      expect((await prisma.libraryItem.findUniqueOrThrow({ where: { id: item.id } })).withdrawnAt).toBeNull();
      // And a restore, the other way round, with a delete after it
      await withdrawTeamCopy(item.id, personOf('owner'), ctx());
      const deleting = jest.spyOn(prisma, '$transaction').mockImplementationOnce(((...args: unknown[]) => real(...args).then(async (done) => {
        await deleteTeamCopy(item.id, personOf('owner'), ctx());
        return done;
      })) as never);
      try {
        expect((await restoreTeamCopy(item.id, personOf('owner'), ctx())).item.withdrawn).toBe(false);
      } finally {
        deleting.mockRestore();
      }
      expect(await prisma.libraryItem.count({ where: { id: item.id } })).toBe(0);
      // Gone before it began: not there
      expect(await refused(withdrawTeamCopy(item.id, personOf('owner'), ctx()))).toBe('not_found');
    });

    test('C: a sweep takes every batch that is due, without waiting for anyone to delete anything, and a bucket that refuses ends it with everything still listed', async () => {
      const keys = Array.from({ length: 1100 }, (_, index) => `queued/${tag}/sweep-${index}`);
      await prisma.artifactRetiredFile.createMany({ data: keys.map((key) => ({ key })) });
      const removed: string[] = [];
      const bucket = { ...fakeFiles, remove: jest.fn(async (batch: string[]) => void removed.push(...batch)) };
      // One request-time pass takes one batch only
      await retireLibraryFiles({ files: bucket, now: new Date() });
      expect(removed).toHaveLength(500);
      // The sweep takes the rest
      await runLibrarySweep(bucket, new Date());
      expect(new Set(removed).size).toBe(1100);
      expect(await prisma.artifactRetiredFile.count({ where: { key: { startsWith: `queued/${tag}/sweep-` } } })).toBe(0);
      // A bucket that refuses
      await prisma.artifactRetiredFile.createMany({ data: keys.slice(0, 3).map((key) => ({ key })) });
      const refusing = { ...fakeFiles, remove: jest.fn(async () => { throw new Error('down'); }) };
      const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        await runLibrarySweep(refusing, new Date());
      } finally {
        logged.mockRestore();
      }
      expect(refusing.remove).toHaveBeenCalledTimes(1);
      expect(await prisma.artifactRetiredFile.count({ where: { key: { startsWith: `queued/${tag}/sweep-` } } })).toBe(3);
      await prisma.artifactRetiredFile.deleteMany({ where: { key: { startsWith: `queued/${tag}/sweep-` } } });
    });

    test('C: the sweep timer starts once, runs on its own, survives a run that fails, and stops', async () => {
      jest.useFakeTimers();
      try {
        const run = jest.fn().mockRejectedValueOnce(new Error('the bucket is down')).mockResolvedValue(undefined);
        const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        startLibrarySweep(run, 1000);
        startLibrarySweep(jest.fn(), 1000);
        await jest.advanceTimersByTimeAsync(3100);
        expect(run).toHaveBeenCalledTimes(3);
        logged.mockRestore();
        stopLibrarySweep();
        await jest.advanceTimersByTimeAsync(5000);
        expect(run).toHaveBeenCalledTimes(3);
      } finally {
        stopLibrarySweep();
        jest.useRealTimers();
      }
    });

    test('C: a page that could not be read is not claimed: the same address works when storage is back, and is then tied to the browser as before', async () => {
      const opened = await openTeamCopy((await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: (await makeArtifact('maker')).id }, ctx())).item.id, personOf('member'), null, ctx());
      const token = tokenOf(opened.version.url as string);
      const broken = { files: { ...fakeFiles, get: jest.fn().mockRejectedValueOnce(new Error('storage is down')) }, now: new Date() };
      await expect(serveLibraryFile(request(token, 1, 'index.html'), broken)).rejects.toThrow('storage is down');
      expect((await prisma.libraryPass.findUniqueOrThrow({ where: { tokenHash: hashOf(token) } })).redeemedAt).toBeNull();
      const page = await serveLibraryFile(request(token, 1, 'index.html'), ctx());
      expect(page.status).toBe(200);
      const cookie = /^(af_[^=]+=[^;]+)/.exec(page.headers['Set-Cookie'])?.[1] as string;
      expect(cookie).toBeTruthy();
      // Claimed now: a request without the cookie opens nothing, one with it does
      expect(await refused(serveLibraryFile(request(token, 1, 'index.html'), ctx()))).toBe('opened_elsewhere');
      expect((await serveLibraryFile(request(token, 1, 'index.html', { cookies: cookie }), ctx())).status).toBe(200);
      // A claimed pass is not read from storage for a request that has no cookie
      const reads = jest.fn(fakeFiles.get);
      expect(await refused(serveLibraryFile(request(token, 1, 'index.html'), { files: { ...fakeFiles, get: reads }, now: new Date() }))).toBe('opened_elsewhere');
      expect(reads).not.toHaveBeenCalled();
    });

    describe('A: deleting a Universe', () => {
      const session = async (userId: string, run: () => Promise<Response>) => {
        mockedSession.current = { id: userId, isSuperAdmin: false };
        try {
          return await run();
        } finally {
          mockedSession.current = null;
        }
      };
      const deleteAs = (userId: string, universeId: string) => session(userId, () => deleteUniverseRoute(new NextRequest(`http://orbit.test/api/admin/universes/${universeId}`, { method: 'DELETE' }), { params: Promise.resolve({ id: universeId }) }));

      test('an owner who gave the Universe away a moment ago deletes nothing, though the check before the delete saw them as the owner', async () => {
        const id = await makeUniverse('race', 'owner');
        const theirs = await makeArtifact('owner');
        await join('race', 'maker');
        const item = (await addTeamCopy({ universeId: id, person: personOf('owner'), artifactId: theirs.id }, ctx())).item;
        // The offer is accepted between the check of who owns it and the delete
        const accepted = jest.spyOn(prisma.ownershipOffer, 'findUnique').mockImplementationOnce((async () => {
          await prisma.universe.update({ where: { id }, data: { ownerId: people.maker.id } });
          return null;
        }) as never);
        try {
          expect((await deleteAs(people.owner.id, id)).status).toBe(403);
        } finally {
          accepted.mockRestore();
        }
        expect(await prisma.universe.count({ where: { id } })).toBe(1);
        expect(await prisma.libraryItem.count({ where: { id: item.id } })).toBe(1);
        // The new owner can, and an owner who still owns it can too
        expect((await deleteAs(people.maker.id, id)).status).toBe(200);
        expect(await prisma.universe.count({ where: { id } })).toBe(0);
      });

      test('an owner who still owns it deletes it, and one who never did is refused before anything is read', async () => {
        const id = await makeUniverse('owned', 'owner');
        expect((await deleteAs(people.maker.id, id)).status).toBe(403);
        expect(await prisma.universe.count({ where: { id } })).toBe(1);
        expect((await deleteAs(people.owner.id, id)).status).toBe(200);
        expect(await prisma.universe.count({ where: { id } })).toBe(0);
      });
    });
  });

  describe('what the game screens ask: teams, teams left, and reports to the admins', () => {
    let id: string;
    let mine: { id: string; latest: number };
    let itemId: string;

    beforeAll(async () => {
      id = await makeUniverse('screens', 'owner');
      for (const who of ['maker', 'member', 'editor']) await join('screens', who, who === 'editor' ? 'editor' : undefined);
      mine = await makeArtifact('maker', { versions: 2 });
      itemId = (await addTeamCopy({ universeId: id, person: personOf('maker'), artifactId: mine.id, version: 1 }, ctx())).item.id;
    });

    test('a team is listed with its number of people, and the team copy of the artifact asked about', async () => {
      const team = (await listLibraryTeams({ person: personOf('maker'), artifactId: mine.id })).teams.find((row) => row.id === id);
      // The owner and three members
      expect(team).toMatchObject({ name: 'Team screens', members: 4, copy: { itemId, latestVersion: 1, sourceVersion: 1, mine: true } });
      expect(Date.parse(team?.copy?.updatedAt ?? '')).not.toBeNaN();
    });

    test('someone else never hears of a team copy through an artifact that is not theirs, and a withdrawn copy is not named', async () => {
      const theirs = (await listLibraryTeams({ person: personOf('member'), artifactId: mine.id })).teams.find((row) => row.id === id);
      expect(theirs).toBeDefined();
      expect(theirs).not.toHaveProperty('copy');
      await withdrawTeamCopy(itemId, personOf('owner'), ctx());
      try {
        expect((await listLibraryTeams({ person: personOf('maker'), artifactId: mine.id })).teams.find((row) => row.id === id)).not.toHaveProperty('copy');
      } finally {
        await restoreTeamCopy(itemId, personOf('owner'), ctx());
      }
    });

    test('outsiders, world-only people and banned members are not given a team; a guest is asked to sign in', async () => {
      for (const who of ['outsider', 'worldonly']) {
        expect((await listLibraryTeams({ person: personOf(who) })).teams.map((row) => row.id)).not.toContain(id);
      }
      const ban = await prisma.ban.create({ data: { userId: people.member.id, universeId: id, isActive: true, reason: 'test', bannedById: people.owner.id } });
      try {
        const answer = await listLibraryTeams({ person: personOf('member') });
        expect(answer.teams.map((row) => row.id)).not.toContain(id);
        // A ban is not leaving
        expect(answer.left.map((row) => row.id)).not.toContain(id);
      } finally {
        await prisma.ban.delete({ where: { id: ban.id } });
      }
      expect(await refused(listLibraryTeams({ person: personOf('guest') }))).toBe('sign_in_required');
    });

    test('someone who left is told the team keeps what they added: the name and how many, nothing else', async () => {
      const leaver = 'second';
      await join('screens', leaver);
      const theirs = await makeArtifact(leaver);
      await addTeamCopy({ universeId: id, person: personOf(leaver), artifactId: theirs.id }, ctx());
      expect((await listLibraryTeams({ person: personOf(leaver) })).left.map((row) => row.id)).not.toContain(id);
      await leaveUniverse(prisma, id, people[leaver].id);
      const answer = await listLibraryTeams({ person: personOf(leaver) });
      expect(answer.teams.map((row) => row.id)).not.toContain(id);
      expect(answer.left.find((row) => row.id === id)).toEqual({ id, name: 'Team screens', items: 1 });
    });

    test('someone banned and then removed is not told of the team as one they left', async () => {
      const leaver = 'second';
      const theirs = await makeArtifact(leaver);
      await join('screens', leaver);
      await addTeamCopy({ universeId: id, person: personOf(leaver), artifactId: theirs.id }, ctx());
      await leaveUniverse(prisma, id, people[leaver].id);
      const ban = await prisma.ban.create({ data: { userId: people[leaver].id, universeId: id, isActive: true } });
      try {
        expect((await listLibraryTeams({ person: personOf(leaver) })).left.map((row) => row.id)).not.toContain(id);
      } finally {
        await prisma.ban.delete({ where: { id: ban.id } });
      }
      expect((await listLibraryTeams({ person: personOf(leaver) })).left.map((row) => row.id)).toContain(id);
    });

    test('a member reports once however often they say it; only arrangers see the count, and they can clear it', async () => {
      expect(await reportTeamCopy(itemId, personOf('member'))).toEqual({ reported: true });
      await reportTeamCopy(itemId, personOf('member'));
      expect(await prisma.libraryReport.count({ where: { itemId } })).toBe(1);
      const seen = async (who: string) => (await listTeamLibrary({ universeId: id, person: personOf(who) }, ctx())).items.find((row) => row.id === itemId);
      expect(await seen('owner')).toMatchObject({ reports: 1, mine: false });
      expect(await seen('editor')).toMatchObject({ reports: 1 });
      expect(await seen('member')).not.toHaveProperty('reports');
      expect(await seen('maker')).toMatchObject({ mine: true });
      expect((await openTeamCopy(itemId, personOf('owner'), null, ctx())).item.reports).toBe(1);
      expect(await refused(clearTeamCopyReports(itemId, personOf('member')))).toBe('organize_required');
      await clearTeamCopyReports(itemId, personOf('editor'));
      expect(await seen('owner')).not.toHaveProperty('reports');
    });

    test('a report reaches Universe too, and nothing the team does takes it away', async () => {
      const work = await makeArtifact('maker');
      const copy = (await addTeamCopy({ universeId: id, person: personOf('maker'), artifactId: work.id }, ctx())).item;
      await reportTeamCopy(copy.id, personOf('member'));
      const mine = async () => (await openPlatformReports()).reports.filter((row) => row.title === copy.title);
      expect(await mine()).toMatchObject([{ universe: 'Team screens', reporterId: people.member.id, addedBy: 'maker', copy: 'there' }]);

      await clearTeamCopyReports(copy.id, personOf('editor'));
      expect(await mine()).toHaveLength(1);
      // Universe looked and closed it; a second tap changes nothing until the team's own record is gone
      const first = (await mine())[0];
      expect(await closePlatformReport(first, people.root.id)).toBe(true);
      expect(await closePlatformReport(first, people.root.id)).toBe(false);
      expect(await mine()).toEqual([]);
      await reportTeamCopy(copy.id, personOf('member'));
      expect(await mine()).toHaveLength(1);
      await closePlatformReport((await mine())[0], people.root.id);
      await reportTeamCopy(copy.id, personOf('member'));
      expect(await mine()).toEqual([]);
      await clearTeamCopyReports(copy.id, personOf('editor'));
      await reportTeamCopy(copy.id, personOf('member'));

      await withdrawTeamCopy(copy.id, personOf('owner'), ctx());
      expect(await mine()).toMatchObject([{ copy: 'removed' }]);
      await deleteTeamCopy(copy.id, personOf('owner'), ctx());
      expect(await mine()).toMatchObject([{ copy: 'deleted' }]);
    });

    test('a report sent again goes to the top, and a Close from before it was sent again does nothing', async () => {
      const send = async () => {
        const work = await makeArtifact('maker');
        const copy = (await addTeamCopy({ universeId: id, person: personOf('maker'), artifactId: work.id }, ctx())).item;
        await reportTeamCopy(copy.id, personOf('member'), new Date(Date.now() - 60_000));
        return copy;
      };
      const older = await send();
      const newer = await send();
      const open = async () => (await openPlatformReports()).reports.filter((row) => [older.id, newer.id].includes(row.itemId));
      const shown = (await open()).find((row) => row.itemId === older.id)!;
      expect(await closePlatformReport(shown, people.root.id)).toBe(true);
      await clearTeamCopyReports(older.id, personOf('editor'));
      await reportTeamCopy(older.id, personOf('member'));
      const again = await open();
      expect(again.map((row) => row.itemId)).toEqual([older.id, newer.id]);
      expect(again[0].number).toBe(shown.number);
      expect(await closePlatformReport(shown, people.root.id)).toBe(false);
      expect(await open()).toHaveLength(2);
      // The page after a report starts with the one sent before it, whatever their numbers
      const after = (await openPlatformReports(again[0])).reports.map((row) => row.itemId);
      expect(after).toContain(newer.id);
      expect(after).not.toContain(older.id);
      for (const row of again) await closePlatformReport(row, people.root.id);
    });

    test('only a super admin reads or closes Universe’s reports', async () => {
      const before = process.env.SUPER_ADMINS;
      process.env.SUPER_ADMINS = `root-${tag}@example.test`;
      const get = () => reportsRoute(new NextRequest('http://orbit.test/api/admin/library-reports'));
      const patch = (body: unknown) => closeRoute(new NextRequest('http://orbit.test/api/admin/library-reports', { method: 'PATCH', body: JSON.stringify(body) }));
      try {
        for (const session of [null, { id: people.owner.id, email: `owner-${tag}@example.test` }]) {
          mockedSession.current = session as typeof mockedSession.current;
          expect((await get()).status).toBe(403);
          expect((await patch({ number: 1, createdAt: new Date().toISOString() })).status).toBe(403);
        }
        mockedSession.current = { id: people.root.id, email: `root-${tag}@example.test` } as unknown as typeof mockedSession.current;
        const listed = await get();
        expect(listed.status).toBe(200);
        const [latest] = (await listed.json()).reports as { number: number; createdAt: string }[];
        const paged = await reportsRoute(new NextRequest(`http://orbit.test/api/admin/library-reports?before=${latest.number}&beforeAt=${encodeURIComponent(latest.createdAt)}`));
        expect(paged.status).toBe(200);
        expect((await reportsRoute(new NextRequest(`http://orbit.test/api/admin/library-reports?before=${latest.number}`))).status).toBe(400);
        expect((await patch({ number: latest.number })).status).toBe(400);
        expect((await patch({ number: 2_000_000_000, createdAt: latest.createdAt })).status).toBe(404);
        expect((await patch({ number: 1, createdAt: latest.createdAt, extra: true })).status).toBe(400);
        expect((await patch({ number: latest.number, createdAt: latest.createdAt })).status).toBe(200);
      } finally {
        mockedSession.current = null;
        process.env.SUPER_ADMINS = before;
      }
    });

    test('a copy Universe removes stays removed until Universe puts it back', async () => {
      const work = await makeArtifact('maker');
      const copy = (await addTeamCopy({ universeId: id, person: personOf('maker'), artifactId: work.id }, ctx())).item;
      await reportTeamCopy(copy.id, personOf('member'));
      const notices = () => prisma.userNotice.findMany({ where: { kind: 'library-removed', dedupeKey: { startsWith: `library-removed:${copy.id}:` } } });
      const seen = async (who: string) => (await listTeamLibrary({ universeId: id, person: personOf(who), includeWithdrawn: true }, ctx())).items.find((row) => row.id === copy.id);

      expect(await removeForUniverse(copy.id, people.root.id, 'Not allowed here', ctx())).toEqual({ unread: 0 });
      expect(await removeForUniverse(copy.id, people.root.id, 'Again', ctx())).toBeNull();
      // The owner and the person who added it, not the reporter and not an Editor
      const told = await notices();
      expect(told.map((row) => row.userId).sort()).toEqual([people.owner.id, people.maker.id].sort());
      expect(told[0]).toMatchObject({ title: `Universe removed “${copy.title}”`, body: 'It was in the Team screens Library. Reason: Not allowed here', dismissedAt: null });
      expect((await openPlatformReports()).reports.filter((row) => row.itemId === copy.id)).toEqual([]);
      expect((await removedByUniverse()).removed).toContainEqual(expect.objectContaining({ itemId: copy.id, universe: 'Team screens', addedBy: 'maker', reason: 'Not allowed here' }));

      expect(await seen('owner')).toMatchObject({ withdrawn: true, removedByUniverse: { reason: 'Not allowed here' } });
      expect(await seen('maker')).toBeUndefined();
      expect(await refused(openTeamCopy(copy.id, personOf('owner'), null, ctx()))).toBe('not_found');
      expect(await refused(restoreTeamCopy(copy.id, personOf('owner'), ctx()))).toBe('removed_by_universe');
      expect(await refused(deleteTeamCopy(copy.id, personOf('owner'), ctx()))).toBe('removed_by_universe');
      expect(await refused(addTeamCopy({ universeId: id, person: personOf('maker'), artifactId: work.id }, ctx()))).toBe('already_in_library');

      expect(await putBackForUniverse(copy.id, people.root.id)).toBe(true);
      expect(await putBackForUniverse(copy.id, people.root.id)).toBe(false);
      expect(await seen('maker')).toMatchObject({ withdrawn: false });
      expect((await seen('owner'))?.removedByUniverse).toBeUndefined();
      expect((await notices()).every((row) => row.dismissedAt)).toBe(true);
    });

    test('a removal the universe made before Universe’s stays after Universe puts the copy back', async () => {
      const work = await makeArtifact('maker');
      const copy = (await addTeamCopy({ universeId: id, person: personOf('maker'), artifactId: work.id }, ctx())).item;
      await join('screens', 'admin', 'admin');
      await withdrawTeamCopy(copy.id, personOf('owner'), ctx());
      expect(await removeForUniverse(copy.id, people.root.id, 'Not allowed here', ctx())).toEqual({ unread: 0 });
      // Admins are told too
      expect((await prisma.userNotice.findMany({ where: { dedupeKey: { startsWith: `library-removed:${copy.id}:` } } })).map((row) => row.userId)).toContain(people.admin.id);
      expect(await putBackForUniverse(copy.id, people.root.id)).toBe(true);
      expect(await prisma.libraryItem.findUniqueOrThrow({ where: { id: copy.id } })).toMatchObject({ withdrawnById: people.owner.id, platformRemovedAt: null });
      await restoreTeamCopy(copy.id, personOf('owner'), ctx());
    });

    test('a removed page is not taken in again while the removal stands, and the removal is on record', async () => {
      const work = await makeArtifact('maker');
      const copy = (await addTeamCopy({ universeId: id, person: personOf('maker'), artifactId: work.id }, ctx())).item;
      const page = await fakeFiles.get((await prisma.libraryItemVersion.findFirstOrThrow({ where: { itemId: copy.id } })).fileKey);
      // The same page saved again as another artifact
      const again = await makeArtifact('maker');
      await fakeFiles.put((await prisma.artifactVersion.findFirstOrThrow({ where: { artifactId: again.id } })).fileKey, page, 'text/html');
      const add = () => addTeamCopy({ universeId: id, person: personOf('maker'), artifactId: again.id }, ctx());

      expect(await removeForUniverse(copy.id, people.root.id, 'Not allowed here', ctx())).toEqual({ unread: 0 });
      expect(await refused(add())).toBe('removed_by_universe');
      // Share is told before the confirm, not after it
      expect(await checkTeamCopy({ universeId: id, person: personOf('maker'), artifactId: again.id }, ctx())).toMatchObject({ action: 'none', reason: 'removed_by_universe' });
      const record = () => prisma.libraryPlatformRemoval.findFirstOrThrow({ where: { itemId: copy.id } });
      expect(await record()).toMatchObject({ universeId: id, title: copy.title, reason: 'Not allowed here', removedById: people.root.id, putBackAt: null });

      expect(await putBackForUniverse(copy.id, people.root.id)).toBe(true);
      expect(await record()).toMatchObject({ reason: 'Not allowed here', putBackById: people.root.id, putBackAt: expect.any(Date) });
      expect((await checkTeamCopy({ universeId: id, person: personOf('maker'), artifactId: again.id }, ctx())).action).toBe('add');
      expect(await refused(add())).toBe('allowed');
    });

    test('a page the bucket cannot give is counted, and the removal goes ahead', async () => {
      const work = await makeArtifact('maker');
      const copy = (await addTeamCopy({ universeId: id, person: personOf('maker'), artifactId: work.id }, ctx())).item;
      const files = { get: async () => { throw new Error('bucket down'); } };
      expect(await removeForUniverse(copy.id, people.root.id, 'Not allowed here', { files })).toEqual({ unread: 1 });
      expect(Sentry.captureException).toHaveBeenCalled();
      await putBackForUniverse(copy.id, people.root.id);
    });

    test('the database keeps a removed copy withdrawn, whoever writes, and a banned admin is not told of it', async () => {
      const work = await makeArtifact('maker');
      const copy = (await addTeamCopy({ universeId: id, person: personOf('maker'), artifactId: work.id }, ctx())).item;
      const ban = await prisma.ban.create({ data: { userId: people.admin.id, universeId: id, isActive: true } });
      try {
        expect(await removeForUniverse(copy.id, people.root.id, 'Not allowed here', ctx())).toEqual({ unread: 0 });
        const told = (await prisma.userNotice.findMany({ where: { dedupeKey: { startsWith: `library-removed:${copy.id}:` } } })).map((row) => row.userId);
        expect(told.sort()).toEqual([people.owner.id, people.maker.id].sort());
        // What an Orbit from before the removal would write to put it back
        await expect(prisma.libraryItem.update({ where: { id: copy.id }, data: { withdrawnAt: null, withdrawnById: null } })).rejects.toThrow(/removed_stays_withdrawn/);
      } finally {
        await prisma.ban.delete({ where: { id: ban.id } });
        await putBackForUniverse(copy.id, people.root.id);
      }
    });

    test('only a super admin removes a copy or puts it back, and a reason is asked for', async () => {
      const before = process.env.SUPER_ADMINS;
      process.env.SUPER_ADMINS = `root-${tag}@example.test`;
      const call = (route: typeof removeRoute, method: string, body: unknown, headers: Record<string, string> = {}) =>
        route(new NextRequest('http://orbit.test/api/admin/library-reports', { method, body: JSON.stringify(body), headers }));
      const work = await makeArtifact('maker');
      const copy = (await addTeamCopy({ universeId: id, person: personOf('maker'), artifactId: work.id }, ctx())).item;
      try {
        mockedSession.current = { id: people.owner.id, email: `owner-${tag}@example.test` } as unknown as typeof mockedSession.current;
        expect((await call(removeRoute, 'POST', { itemId: copy.id, reason: 'x' })).status).toBe(403);
        expect((await call(putBackRoute, 'DELETE', { itemId: copy.id })).status).toBe(403);
        mockedSession.current = { id: people.root.id, email: `root-${tag}@example.test` } as unknown as typeof mockedSession.current;
        expect((await call(removeRoute, 'POST', { itemId: copy.id, reason: 'x' }, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
        for (const reason of ['', '   ', 'x'.repeat(501)]) expect((await call(removeRoute, 'POST', { itemId: copy.id, reason })).status).toBe(400);
        expect((await call(putBackRoute, 'DELETE', { itemId: copy.id })).status).toBe(404);
        expect((await call(removeRoute, 'POST', { itemId: copy.id, reason: ' Not allowed here ' })).status).toBe(200);
        expect((await call(removeRoute, 'POST', { itemId: copy.id, reason: 'x' })).status).toBe(404);
        const listed = await (await reportsRoute(new NextRequest('http://orbit.test/api/admin/library-reports?removed=0'))).json();
        expect(listed.removed.find((row: { itemId: string }) => row.itemId === copy.id)).toMatchObject({ reason: 'Not allowed here' });
        expect((await call(putBackRoute, 'DELETE', { itemId: copy.id })).status).toBe(200);
      } finally {
        mockedSession.current = null;
        process.env.SUPER_ADMINS = before;
      }
    });

    test('nobody outside the team can report, and reports go with the copy', async () => {
      expect(await refused(reportTeamCopy(itemId, personOf('outsider')))).toBe('not_found');
      await reportTeamCopy(itemId, personOf('member'));
      await deleteTeamCopy(itemId, personOf('owner'), ctx());
      expect(await prisma.libraryReport.count({ where: { itemId } })).toBe(0);
    });

    test('the two routes ask for the game server’s token and keep to their bodies', async () => {
      const call = (route: typeof teamsRoute, body: unknown, token: string | null) =>
        route(new NextRequest('http://orbit.test/api/library', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } }), {
          params: Promise.resolve({ id: 'nothing' }),
        });
      const before = process.env.ADMIN_API_TOKEN;
      process.env.ADMIN_API_TOKEN = 'game-token';
      try {
        expect((await call(teamsRoute, { person: personOf('maker') }, null)).status).toBe(401);
        expect((await call(teamsRoute, { person: personOf('maker'), extra: 1 }, 'game-token')).status).toBe(400);
        expect((await call(teamsRoute, { person: personOf('maker') }, 'game-token')).status).toBe(200);
        expect((await call(reportRoute, { person: personOf('maker') }, null)).status).toBe(401);
        expect((await call(reportRoute, { person: personOf('maker') }, 'game-token')).status).toBe(404);
      } finally {
        if (before === undefined) delete process.env.ADMIN_API_TOKEN;
        else process.env.ADMIN_API_TOKEN = before;
      }
    });
  });

  describe('the Library asks again when it writes: someone removed or banned while their own upload ran adds nothing (release check, finding 7b)', () => {
    let n = 0;
    const newKeys = (before: Set<string>) => [...store.files.keys()].filter((key) => !before.has(key));
    /** A member who is out by the time the write starts: `leave` runs when their upload is in the bucket. */
    async function inTheMiddle(role: 'admin' | undefined, leave: (userId: string) => Promise<unknown>) {
      const who = `mid${n++}x${tag}`;
      await makeUser(who);
      await join('a', who, role);
      let left = false;
      const files = { ...fakeFiles, put: async (...args: Parameters<typeof fakeFiles.put>) => { const done = await fakeFiles.put(...args); if (!left) { left = true; await leave(people[who].id); } return done; } };
      return { who, ctxMid: () => ({ files, now: new Date() }) };
    }
    const removeFromUniverse = (userId: string) => prisma.universeMember.deleteMany({ where: { universeId: universes.a, userId } });
    const banFromWorld = async (userId: string) => {
      const world = await prisma.world.findFirstOrThrow({ where: { universeId: universes.a } });
      return prisma.ban.create({ data: { userId, worldId: world.id, isActive: true } });
    };

    test('add: removed during the upload -> not found, no copy, no file left, nothing listed', async () => {
      const { who, ctxMid } = await inTheMiddle(undefined, removeFromUniverse);
      const source = await makeArtifact(who, { media: true });
      const before = new Set(store.files.keys());
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf(who), artifactId: source.id }, ctxMid()))).toBe('not_found');
      expect(await prisma.libraryItem.count({ where: { sourceArtifactId: source.id } })).toBe(0);
      expect(newKeys(before)).toEqual([]);
      expect(await prisma.libraryPendingFile.count({ where: { key: { startsWith: `library/${universes.a}/` } } })).toBe(0);
    });

    test('add: Universe removes that page during the upload -> refused, no copy, no file left', async () => {
      let page = '';
      const { who, ctxMid } = await inTheMiddle(undefined, (userId) =>
        prisma.libraryPlatformRemoval.create({
          data: { itemId: randomUUID(), universeId: universes.a, title: 'Removed', reason: 'test', contentHashes: [pageHash(page)], removedAt: new Date(), removedById: userId },
        }),
      );
      const source = await makeArtifact(who);
      const version = await prisma.artifactVersion.findFirstOrThrow({ where: { artifactId: source.id } });
      page = await fakeFiles.get(version.fileKey);
      const before = new Set(store.files.keys());
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf(who), artifactId: source.id }, ctxMid()))).toBe('removed_by_universe');
      expect(await prisma.libraryItem.count({ where: { sourceArtifactId: source.id } })).toBe(0);
      expect(newKeys(before)).toEqual([]);
    });

    test('add: banned from a world during the upload -> not found, no copy', async () => {
      const { who, ctxMid } = await inTheMiddle(undefined, banFromWorld);
      const source = await makeArtifact(who);
      const before = new Set(store.files.keys());
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf(who), artifactId: source.id }, ctxMid()))).toBe('not_found');
      expect(await prisma.libraryItem.count({ where: { sourceArtifactId: source.id } })).toBe(0);
      expect(newKeys(before)).toEqual([]);
    });

    test('add onto a shelf: an organizer who lost the right during the upload is told so, and nothing is added', async () => {
      const { who, ctxMid } = await inTheMiddle('admin', (userId) => prisma.universeMemberRole.deleteMany({ where: { member: { universeId: universes.a, userId } } }));
      const shelf = (await createShelf({ universeId: universes.a, person: personOf('admin'), name: `Mid ${tag} ${n}` }, ctx())).shelf;
      const source = await makeArtifact(who);
      const before = new Set(store.files.keys());
      expect(await refused(addTeamCopy({ universeId: universes.a, person: personOf(who), artifactId: source.id, shelfId: shelf.id }, ctxMid()))).toBe('organize_required');
      expect(await prisma.libraryItem.count({ where: { sourceArtifactId: source.id } })).toBe(0);
      expect(newKeys(before)).toEqual([]);
    });

    test('update: removed during the upload -> not found, still one version, the new file is gone', async () => {
      const { who, ctxMid } = await inTheMiddle(undefined, removeFromUniverse);
      const source = await makeArtifact(who, { versions: 2 });
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf(who), artifactId: source.id, version: 1 }, ctx())).item;
      const before = new Set(store.files.keys());
      expect(await refused(updateTeamCopy({ itemId: item.id, person: personOf(who), version: 2 }, ctxMid()))).toBe('not_found');
      expect(await prisma.libraryItemVersion.count({ where: { itemId: item.id } })).toBe(1);
      expect((await prisma.libraryItem.findUniqueOrThrow({ where: { id: item.id } })).latestVersion).toBe(1);
      expect(newKeys(before)).toEqual([]);
    });

    test('withdraw, restore and delete: someone who lost Manage (or the Library) just as the write starts changes nothing', async () => {
      const source = await makeArtifact('maker');
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      const original = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
      const lose = async (name: string, how: 'removed' | 'banned', call: (person: ReturnType<typeof personOf>) => Promise<unknown>) => {
        const who = `man-${name}-${n++}x${tag}`;
        await makeUser(who);
        // A member who is an Administrator: the right to withdraw, restore and delete
        const role = await prisma.role.findFirstOrThrow({ where: { universeId: universes.a, key: 'root' } });
        await joinUniverse(prisma, { universeId: universes.a, userId: people[who].id, worlds: { allWorlds: true, worldIds: [] }, roles: [{ roleId: role.id, scope: { allWorlds: true, worldIds: [] } }] });
        const spy = jest.spyOn(prisma, '$transaction').mockImplementationOnce((async (...args: unknown[]) => {
          if (how === 'removed') await prisma.universeMember.deleteMany({ where: { universeId: universes.a, userId: people[who].id } });
          else await banFromWorld(people[who].id);
          return original(...args);
        }) as never);
        try {
          expect([name, how, await refused(call(personOf(who)))]).toEqual([name, how, 'not_found']);
        } finally {
          spy.mockRestore();
        }
      };
      // The same person, before losing anything, is allowed (the test would mean nothing otherwise)
      const ok = `man-ok-${n++}x${tag}`;
      await makeUser(ok);
      const adminRole = await prisma.role.findFirstOrThrow({ where: { universeId: universes.a, key: 'root' } });
      await joinUniverse(prisma, { universeId: universes.a, userId: people[ok].id, worlds: { allWorlds: true, worldIds: [] }, roles: [{ roleId: adminRole.id, scope: { allWorlds: true, worldIds: [] } }] });
      expect((await withdrawTeamCopy(item.id, personOf(ok), ctx())).item.withdrawn).toBe(true);
      await restoreTeamCopy(item.id, personOf(ok), ctx());
      for (const how of ['removed', 'banned'] as const) {
        await lose('withdraw', how, (person) => withdrawTeamCopy(item.id, person, ctx()));
        expect((await prisma.libraryItem.findUniqueOrThrow({ where: { id: item.id } })).withdrawnAt).toBeNull();
        await prisma.libraryItem.update({ where: { id: item.id }, data: { withdrawnAt: new Date(), withdrawnById: people[ok].id } });
        await lose('restore', how, (person) => restoreTeamCopy(item.id, person, ctx()));
        expect((await prisma.libraryItem.findUniqueOrThrow({ where: { id: item.id } })).withdrawnAt).not.toBeNull();
        await prisma.libraryItem.update({ where: { id: item.id }, data: { withdrawnAt: null, withdrawnById: null } });
        await lose('delete', how, (person) => deleteTeamCopy(item.id, person, ctx()));
        expect(await prisma.libraryItem.count({ where: { id: item.id } })).toBe(1);
        await prisma.ban.deleteMany({ where: { userId: { in: Object.values(people).map((person) => person.id) }, universeId: null, world: { universeId: universes.a } } });
      }
    });

    test('shelf rename and delete: an organizer who lost the right just as the write starts changes nothing', async () => {
      const shelf = (await createShelf({ universeId: universes.a, person: personOf('admin'), name: `Keep ${tag} ${n}` }, ctx())).shelf;
      const original = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
      const calls: [string, (person: ReturnType<typeof personOf>) => Promise<unknown>][] = [
        ['rename', (person) => renameShelf({ shelfId: shelf.id, person, name: `Gone ${tag}` }, ctx())],
        ['delete', (person) => deleteShelf({ shelfId: shelf.id, person }, ctx())],
      ];
      for (const [name, call] of calls) {
        const who = `shelf2-${name}-${n++}x${tag}`;
        await makeUser(who);
        await join('a', who, 'admin');
        const spy = jest.spyOn(prisma, '$transaction').mockImplementationOnce((async (...args: unknown[]) => {
          await prisma.universeMember.deleteMany({ where: { universeId: universes.a, userId: people[who].id } });
          return original(...args);
        }) as never);
        try {
          expect([name, await refused(call(personOf(who)))]).toEqual([name, 'not_found']);
        } finally {
          spy.mockRestore();
        }
      }
      const still = await prisma.libraryShelf.findUniqueOrThrow({ where: { id: shelf.id } });
      expect(still.name).toBe(shelf.name);
    });

    test('update: the version limit lowered while the upload runs is the one that counts, read on the write\'s own connection', async () => {
      const who = `lim${n++}x${tag}`;
      await makeUser(who);
      await join('a', who);
      const source = await makeArtifact(who, { versions: 2 });
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf(who), artifactId: source.id, version: 1 }, ctx())).item;
      const saved = await prisma.appSetting.findUnique({ where: { key: 'bot-limits' } });
      let lowered = false;
      // The administrator lowers the limit (a real saved setting) while the person's upload is running
      const files = { ...fakeFiles, put: async (...args: Parameters<typeof fakeFiles.put>) => { const done = await fakeFiles.put(...args); if (!lowered) { lowered = true; await prisma.appSetting.upsert({ where: { key: 'bot-limits' }, create: { key: 'bot-limits', value: { artifacts: { versions: 1 } } }, update: { value: { artifacts: { versions: 1 } } } }); } return done; } };
      const before = new Set(store.files.keys());
      // Every connection the pool has is in use: a read through the pool while the Library's lock is held would wait for one, forever
      const pooled = jest.spyOn(prisma.appSetting, 'findUnique');
      try {
        expect(await refused(updateTeamCopy({ itemId: item.id, person: personOf(who), version: 2 }, { files, now: new Date() }))).toBe('too_many_versions');
        // The read made while the lock is held did not go through the pool's client: only the one before the upload did
        expect(pooled).toHaveBeenCalledTimes(1);
      } finally {
        pooled.mockRestore();
        if (saved) await prisma.appSetting.update({ where: { key: 'bot-limits' }, data: { value: saved.value as never } });
        else await prisma.appSetting.deleteMany({ where: { key: 'bot-limits' } });
      }
      expect(await prisma.libraryItemVersion.count({ where: { itemId: item.id } })).toBe(1);
      expect(newKeys(before)).toEqual([]);
    });

    test('shelf writes: created, placed, taken off and put in order only by someone who is still an organizer when the write starts', async () => {
      const source = await makeArtifact('maker');
      const item = (await addTeamCopy({ universeId: universes.a, person: personOf('maker'), artifactId: source.id }, ctx())).item;
      const shelf = (await createShelf({ universeId: universes.a, person: personOf('admin'), name: `Mid shelf ${tag}` }, ctx())).shelf;
      await placeOnShelf({ shelfId: shelf.id, itemId: item.id, person: personOf('admin') }, ctx());
      const original = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
      // Each call: the person's organizer role is taken away just as the write starts
      const calls: [string, (person: ReturnType<typeof personOf>) => Promise<unknown>][] = [
        ['create', (person) => createShelf({ universeId: universes.a, person, name: `Never ${tag}` }, ctx())],
        ['place', (person) => placeOnShelf({ shelfId: shelf.id, itemId: item.id, person }, ctx())],
        ['remove', (person) => removeFromShelf({ shelfId: shelf.id, itemId: item.id, person }, ctx())],
        ['reorder', (person) => reorderShelf({ shelfId: shelf.id, itemIds: [item.id], person }, ctx())],
      ];
      for (const [name, call] of calls) {
        const who = `shelf-${name}-${n++}x${tag}`;
        await makeUser(who);
        await join('a', who, 'admin');
        const spy = jest.spyOn(prisma, '$transaction').mockImplementationOnce((async (...args: unknown[]) => {
          await prisma.universeMember.deleteMany({ where: { universeId: universes.a, userId: people[who].id } });
          return original(...args);
        }) as never);
        try {
          expect([name, await refused(call(personOf(who)))]).toEqual([name, 'not_found']);
        } finally {
          spy.mockRestore();
        }
      }
      expect(await prisma.libraryShelf.count({ where: { universeId: universes.a, name: `Never ${tag}` } })).toBe(0);
      // Untouched: the shelf still holds the copy
      expect(await prisma.libraryShelfItem.count({ where: { shelfId: shelf.id, itemId: item.id } })).toBe(1);
    });
  });
});
