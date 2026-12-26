/**
 * Discover listing core (10 Dec 2026) against a real database: "On Discover" is a setting of the item, only the published version is ever a
 * candidate, and every D13 path takes the old listing off at once (a new version, a rollback, unpublishing, narrower access, deleting, turning
 * the setting off, a Brick that waits deleted). A check result lands only for the exact check that was asked for. Shelves: one primary shelf,
 * admin lock over the maker over the automatic one, "None" apart from "not answered", a retired shelf sends its items to New. Runs only with
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest --runInBand __tests__/api/discover-listing-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NextRequest } from 'next/server';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { createBrick } from '@/lib/brick-create';
import { deleteBrick as deleteBrickReal, undoBrickDelete } from '@/lib/brick-delete';
import { lookAtTemplate, setTemplateDiscover, shareTemplate, stopSharing, type ShareChoices } from '@/lib/brick-templates';
import { ArtifactError } from '@/lib/artifacts';
import { copyArtifact, deleteArtifact as deleteArtifactReal, publishArtifact, setArtifactDiscover, setSharing, unpublishArtifact, readArtifactDiscover, type Context, type Viewer } from '@/lib/artifact-service';
import type { ArtifactFiles } from '@/lib/artifact-storage';
import { ancestorsFor, reconcileDiscover, retireDiscoverOf, MAX_SWITCHES_PER_HOUR, acceptCheckResult, setOnDiscover, discoverStatus, holdListing, listChecking, listOnDiscover, lockShelf, reconcileMissing, recheckListing, releaseHold, unlockShelf, type ItemRef } from '@/lib/discover';
import { pickTemplate } from '@/lib/brick-template-use';
import { PUT as putHold, DELETE as deleteHold } from '@/app/api/admin/discover/listings/[id]/hold/route';
import { DiscoverError, createShelf, listShelves, resolveShelf, retireShelf, updateShelf } from '@/lib/discover-shelves';
import { GET as getShelves, POST as postShelf } from '@/app/api/admin/discover/shelves/route';
import { PUT as putTemplateDiscover } from '@/app/api/bricks/[id]/template/discover/route';
import { runDiscoverSweep, startDiscoverSweep, stopDiscoverSweep, sweepLimits } from '@/lib/discover-sweep';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const NOW = new Date('2026-12-10T12:00:00Z');
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const ANSWER_TIME = at(2000);
/**
 * When a reply to this listing's check is sent: later than any wait a check can be given (a day) after the suite's own clock, and never before the
 * moment the check is due (a Brick template's check is queued by the real clock, so a fixed date would go stale the day it passes).
 */
/** A moment this many minutes from the real time now: the checks of a Brick template are asked and answered in real time. */
const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);
const answerTime = (one: { checkQueuedAt: Date | null }): Date => (one.checkQueuedAt && one.checkQueuedAt > ANSWER_TIME ? new Date(one.checkQueuedAt.getTime() + 1000) : ANSWER_TIME);

/** The artifacts bucket, in memory: only what moving files needs. */
const bucket = new Map<string, string>();
const files: ArtifactFiles = {
  async put(key, body) {
    bucket.set(key, typeof body === 'string' ? body : Buffer.from(body).toString());
  },
  async get(key) {
    return bucket.get(key) ?? '';
  },
  async etag(key) {
    return bucket.get(key) ?? '';
  },
  async read(key) {
    return new TextEncoder().encode(bucket.get(key) ?? '');
  },
  async copy(from, to) {
    bucket.set(to, bucket.get(from) ?? '');
  },
  async remove(keys) {
    keys.forEach((key) => bucket.delete(key));
  },
  urlFor: (key) => `https://bucket.test/${key}`,
};
const ctx = (when = NOW): Context => ({ files, now: when });

type Person = { id: string; uuid: string; email: string };
let sara: Person, omar: Person;
const users: string[] = [];
const shelvesMade: string[] = [];

/**
 * What this suite made, written down BEFORE anything is deleted, so teardown cleans up exactly it and nothing else in a shared database:
 * the ids of its items (their log lines outlive them) and of the pages and templates holds point at (holds outlive their item by design).
 */
const seenItems = new Set<string>();
const seenSources = new Set<string>();
async function remember(): Promise<void> {
  const mine = { OR: [{ ownerId: { in: users } }, { makerBotId: `bot-${tag}` }] };
  const items = await prisma.discoverItem.findMany({ where: { OR: [{ artifact: mine }, { brickTemplate: { makerId: { in: users } } }] }, select: { id: true, artifactId: true, brickTemplateId: true } });
  for (const item of items) {
    seenItems.add(item.id);
    if (item.artifactId) seenSources.add(item.artifactId);
    if (item.brickTemplateId) seenSources.add(item.brickTemplateId);
  }
  // The Brick of a template carries a gate row of its own (a template's gate is its own and its Brick's)
  for (const template of await prisma.brickTemplate.findMany({ where: { makerId: { in: users } }, select: { id: true, botId: true } })) {
    seenSources.add(template.id);
    seenSources.add(template.botId);
  }
  for (const page of await prisma.artifact.findMany({ where: mine, select: { id: true } })) seenSources.add(page.id);
}
/**
 * Removes the rows a suite made: the people and the pages first, THEN the audit events of their items (the database's own log of a delete writes events while the pages are deleted, and they have no foreign key
 * to the item, so a clean-up that ran before the deletes would leave them behind), then the holds and gate rows that outlive their page by design (no foreign key either).
 */
async function removeRows(scope: { users: string[]; items: Set<string>; sources: Set<string> }): Promise<void> {
  await prisma.user.deleteMany({ where: { id: { in: scope.users } } });
  await prisma.artifact.deleteMany({ where: { id: { in: [...scope.sources] } } });
  await prisma.discoverEvent.deleteMany({ where: { itemId: { in: [...scope.items] } } });
  await prisma.discoverHold.deleteMany({ where: { OR: [{ sourceId: { in: [...scope.sources] } }, { key: { in: [...scope.sources] } }] } });
  await prisma.discoverGate.deleteMany({ where: { subjectId: { in: [...scope.sources] } } });
}
/** Runs `run` while the person is banned from everywhere, and lifts the ban when it ends or fails: the ban is made first and everything after it, setup included, is inside its clean-up. */
async function whileBanned(person: Person, run: () => Promise<void>): Promise<void> {
  const ban = await prisma.ban.create({ data: { userId: person.id, worldId: null, universeId: null, isActive: true, reason: 'test' } });
  try {
    await run();
  } finally {
    await prisma.ban.delete({ where: { id: ban.id } });
  }
}
const deleteArtifact = async (...args: Parameters<typeof deleteArtifactReal>) => {
  await remember();
  return deleteArtifactReal(...args);
};
const deleteBrick = async (...args: Parameters<typeof deleteBrickReal>) => {
  await remember();
  return deleteBrickReal(...args);
};
const dropBricks = async (args: Parameters<typeof prisma.bot.deleteMany>[0]) => {
  await remember();
  return prisma.bot.deleteMany(args);
};
const dropPage = async (args: Parameters<typeof prisma.artifact.delete>[0]) => {
  await remember();
  return prisma.artifact.delete(args);
};

const viewer = (person: Person): Viewer => ({ person: { signedIn: true, identifier: person.uuid, name: person.uuid }, inChat: false });

async function artifact(owner: Person | null, options: { versions?: number; openScope?: string } = {}): Promise<string> {
  const versions = options.versions ?? 3;
  const made = await prisma.artifact.create({
    data: { ownerId: owner?.id ?? null, makerBotId: `bot-${tag}`, makerName: 'Maker', title: 'Quest board', kind: 'page', openScope: options.openScope ?? 'link', latestVersion: versions },
  });
  for (let number = 1; number <= versions; number++) {
    const fileKey = `${made.id}/v${number}-${randomUUID().slice(0, 6)}.html`;
    bucket.set(fileKey, `<p>v${number}</p>`);
    await prisma.artifactVersion.create({ data: { artifactId: made.id, number, fileKey, sizeBytes: 10 } });
  }
  return made.id;
}

const art = (id: string): ItemRef => ({ kind: 'artifact', id });
const tpl = (id: string): ItemRef => ({ kind: 'brick_template', id });
const listings = async (ref: ItemRef) => {
  const item = await prisma.discoverItem.findUnique({ where: ref.kind === 'artifact' ? { artifactId: ref.id } : { brickTemplateId: ref.id } });
  if (!item) return [];
  return prisma.discoverListing.findMany({ where: { itemId: item.id }, orderBy: { versionNumber: 'asc' } });
};
const listing = async (ref: ItemRef, version: number) => (await listings(ref)).find((one) => one.versionNumber === version);
const stateOf = async (ref: ItemRef, version: number) => (await listing(ref, version))?.state ?? null;
const passes = (outcomeShelf?: string | null) => ({ kind: 'pass' as const, ...(outcomeShelf !== undefined ? { shelfId: outcomeShelf } : {}) });

/** Answers the open check of this version with `outcome` (default: pass) and says whether it landed. */
async function answer(ref: ItemRef, version: number, outcome: Parameters<typeof acceptCheckResult>[0]['outcome'] = passes()) {
  const one = await listing(ref, version);
  if (!one) throw new Error(`no listing for version ${version}`);
  return acceptCheckResult({ listingId: one.id, epoch: one.epoch, outcome }, answerTime(one));
}
/** Publishes `version` as its owner, with Discover on, and passes its check. */
async function publishAndList(id: string, owner: Person, version: number) {
  await publishArtifact(id, viewer(owner), { version }, ctx());
  expect(await answer(art(id), version)).toMatchObject({ accepted: true });
}
const shelf = async (slug: string) => (await prisma.discoverShelf.findUniqueOrThrow({ where: { slug } })).id;
const newShelf = async (name: string) => {
  const made = await createShelf({ slug: `${name.toLowerCase().replace(/ /g, "-")}-${tag}`, labelEn: name, labelAr: `${name} ع`, aliases: [] }, null);
  shelvesMade.push(made.id);
  return made;
};
const inNew = async () => (await listOnDiscover({ shelf: 'new', limit: 100 }, NOW)).items;
const inNewFor = async (ref: ItemRef) => (await inNew()).filter((one) => (ref.kind === 'artifact' ? one.subjectId === ref.id : one.subjectId === ref.id) && one.kind === ref.kind);

run('Discover listing core, in a real database', () => {
  const addressBefore = process.env.NEXT_PUBLIC_API_URL;
  beforeAll(async () => {
    // "Just you" needs Orbit's own address to serve the files from
    process.env.NEXT_PUBLIC_API_URL = 'https://orbit.example.test';
    const person = async (name: string): Promise<Person> => {
      const user = await prisma.user.create({ data: { uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, name } });
      users.push(user.id);
      return { id: user.id, uuid: user.uuid, email: user.email! };
    };
    sara = await person('sara');
    omar = await person('omar');
  });

  afterEach(async () => {
    await remember();
  });

  afterAll(async () => {
    await remember();
    await removeRows({ users, items: seenItems, sources: seenSources });
    await prisma.discoverEvent.deleteMany({ where: { kind: 'shelf_record', OR: shelvesMade.map((shelfId) => ({ data: { path: ['shelfId'], equals: shelfId } })) } });
    await prisma.discoverShelf.deleteMany({ where: { id: { in: shelvesMade } } });
    if (addressBefore === undefined) delete process.env.NEXT_PUBLIC_API_URL;
    else process.env.NEXT_PUBLIC_API_URL = addressBefore;
    await prisma.$disconnect();
  });

  describe('the setting', () => {
    it('is a setting of the item: on with nothing published makes no listing, and nothing is asked of anyone', async () => {
      const id = await artifact(sara);
      const { discover } = await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      expect(discover).toMatchObject({ on: true, state: 'not_listed', version: null, reason: { code: 'unpublished' } });
      expect(await listings(art(id))).toHaveLength(0);
      expect((await listChecking(500)).some((one) => one.subjectId === id)).toBe(false);
    });

    it('a draft newer than the published version is never a candidate: only the exact published version is', async () => {
      const id = await artifact(sara, { versions: 4 });
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      const rows = await listings(art(id));
      expect(rows.map((one) => one.versionNumber)).toEqual([2]);
      expect(rows[0]).toMatchObject({ state: 'checking', epoch: 1 });
    });

    it('turning it on when a version is already published starts its check, and the check queue names the version and the epoch to answer with', async () => {
      const id = await artifact(sara);
      await publishArtifact(id, viewer(sara), { version: 3 }, ctx());
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      const queued = (await listChecking(500)).find((one) => one.subjectId === id);
      expect(queued).toMatchObject({ kind: 'artifact', version: 3, epoch: 1 });
      expect(queued?.queuedAt).toBeInstanceOf(Date);
    });

    it('is the owner’s alone: someone who can open it by link is told no, a guest’s artifact cannot be listed, and nothing is stored for them', async () => {
      const id = await artifact(sara);
      // Not published: not there for someone outside, so it does not say it is there (the same answer publishing gives)
      await expect(setArtifactDiscover(id, viewer(omar), { on: true }, ctx())).rejects.toMatchObject({ status: 404 });
      await expect(readArtifactDiscover(id, viewer(omar), ctx())).rejects.toMatchObject({ status: 404 });
      // Published: they may open it, but it is not theirs
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      await expect(setArtifactDiscover(id, viewer(omar), { on: true }, ctx())).rejects.toMatchObject({ status: 403 });
      await expect(readArtifactDiscover(id, viewer(omar), ctx())).rejects.toMatchObject({ status: 403 });
      expect(await prisma.discoverItem.count({ where: { artifactId: id } })).toBe(0);
      const guestsId = await artifact(null);
      await expect(setArtifactDiscover(guestsId, viewer(sara), { on: true }, ctx())).rejects.toBeInstanceOf(ArtifactError);
    });

    it('asks for something to change', async () => {
      const id = await artifact(sara);
      await expect(setArtifactDiscover(id, viewer(sara), {}, ctx())).rejects.toMatchObject({ code: 'nothing_to_change', status: 422 });
    });
  });

  describe('D13: what takes a listing off at once', () => {
    it('publishing a new version takes the old listing off in the same step and starts the new one; a late answer for the old one is dropped', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishAndList(id, sara, 2);
      expect((await inNewFor(art(id))).map((one) => one.version)).toEqual([2]);
      const old = await listing(art(id), 2);

      await publishArtifact(id, viewer(sara), { version: 3 }, ctx());
      expect(await listing(art(id), 2)).toMatchObject({ state: 'off', reasonCode: 'new_version', listedAt: null });
      expect(await listing(art(id), 3)).toMatchObject({ state: 'checking', epoch: 1 });
      expect(await inNewFor(art(id))).toHaveLength(0);
      // The answer to the old question arrives late
      expect(await acceptCheckResult({ listingId: old!.id, epoch: old!.epoch, outcome: passes() }, NOW)).toEqual({ accepted: false, why: 'stale' });
      expect(await stateOf(art(id), 2)).toBe('off');
    });

    it('rolling back to an older version never brings its listing back: it is checked again like any new version, with a new epoch', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishAndList(id, sara, 2);
      await publishAndList(id, sara, 3);
      const first = await listing(art(id), 2);
      expect(first?.state).toBe('off');

      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      expect(await stateOf(art(id), 3)).toBe('off');
      const again = await listing(art(id), 2);
      expect(again).toMatchObject({ state: 'checking', reasonCode: null, listedAt: null });
      expect(again!.epoch).toBe(first!.epoch + 1);
      expect(await inNewFor(art(id))).toHaveLength(0);
      // The answer to its earlier life cannot land on this one
      expect(await acceptCheckResult({ listingId: first!.id, epoch: first!.epoch, outcome: passes() }, NOW)).toMatchObject({ accepted: false });
      expect(await answer(art(id), 2)).toMatchObject({ accepted: true });
    });

    it('publishing the same version again changes nothing: its listing, epoch and place in New stay', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishAndList(id, sara, 2);
      const before = await listing(art(id), 2);
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx(at(5)));
      expect(await listing(art(id), 2)).toMatchObject({ state: 'on_discover', epoch: before!.epoch });
      expect(await inNewFor(art(id))).toHaveLength(1);
    });

    it('unpublishing takes it off at once and beats a pending check', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      const pending = await listing(art(id), 2);
      await unpublishArtifact(id, viewer(sara), ctx());
      expect(await listing(art(id), 2)).toMatchObject({ state: 'off', reasonCode: 'unpublished' });
      expect(await acceptCheckResult({ listingId: pending!.id, epoch: pending!.epoch, outcome: passes() }, NOW)).toEqual({ accepted: false, why: 'stale' });
      expect(await inNewFor(art(id))).toHaveLength(0);
    });

    it('narrower access takes it off at once; sharing wide again and publishing is a new check, never the old listing back', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishAndList(id, sara, 2);
      const listed = await listing(art(id), 2);
      await setSharing(id, viewer(sara), { openScope: 'chat' }, ctx());
      expect(await listing(art(id), 2)).toMatchObject({ state: 'off', reasonCode: 'access_narrowed' });
      expect(await inNewFor(art(id))).toHaveLength(0);
      await setSharing(id, viewer(sara), { openScope: 'link' }, ctx());
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      const again = await listing(art(id), 2);
      expect(again).toMatchObject({ state: 'checking' });
      expect(again!.epoch).toBe(listed!.epoch + 1);
    });

    it('becoming Just you (files move) takes it off in the same step', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishAndList(id, sara, 2);
      await setSharing(id, viewer(sara), { openScope: 'me' }, ctx());
      expect(await listing(art(id), 2)).toMatchObject({ state: 'off', reasonCode: 'access_narrowed' });
      expect(await inNewFor(art(id))).toHaveLength(0);
    });

    it('turning the setting Off takes it off and beats a pending check; turning it on again is a new check', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      const pending = await listing(art(id), 2);
      const off = await setArtifactDiscover(id, viewer(sara), { on: false }, ctx());
      expect(off.discover).toMatchObject({ on: false, state: 'off' });
      expect(await listing(art(id), 2)).toMatchObject({ state: 'off', reasonCode: 'owner_off' });
      expect(await acceptCheckResult({ listingId: pending!.id, epoch: pending!.epoch, outcome: passes() }, NOW)).toEqual({ accepted: false, why: 'stale' });
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      expect(await listing(art(id), 2)).toMatchObject({ state: 'checking', epoch: pending!.epoch + 1 });
    });

    it('deleting goes with every listing, and a late answer finds nothing', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      const pending = await listing(art(id), 2);
      await deleteArtifact(id, viewer(sara), ctx());
      expect(await prisma.discoverListing.count({ where: { id: pending!.id } })).toBe(0);
      expect(await prisma.discoverItem.count({ where: { artifactId: id } })).toBe(0);
      expect(await acceptCheckResult({ listingId: pending!.id, epoch: pending!.epoch, outcome: passes() }, NOW)).toEqual({ accepted: false, why: 'stale' });
    });

    it('is checked again at the moment a result lands: a change made outside the usual paths still beats it', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      const pending = await listing(art(id), 2);
      // Someone changes the row by hand: nothing called the hooks
      await prisma.artifact.update({ where: { id }, data: { publishedVersion: 3 } });
      expect(await acceptCheckResult({ listingId: pending!.id, epoch: pending!.epoch, outcome: passes() }, NOW)).toEqual({ accepted: false, why: 'stale' });
      expect(await listing(art(id), 2)).toMatchObject({ state: 'off', reasonCode: 'new_version' });
      expect(await listing(art(id), 3)).toMatchObject({ state: 'checking' });
    });

    it('is never shown if it outlived the step that should have taken it off', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishAndList(id, sara, 2);
      expect(await inNewFor(art(id))).toHaveLength(1);
      await prisma.artifact.update({ where: { id }, data: { openScope: 'me' } });
      expect(await inNewFor(art(id))).toHaveLength(0);
      await prisma.artifact.update({ where: { id }, data: { openScope: 'public', publishedVersion: 3 } });
      expect(await inNewFor(art(id))).toHaveLength(0);
      await prisma.artifact.update({ where: { id }, data: { publishedVersion: 2 } });
      // The page was narrowed, showed another version and came back (written without Discover, as an older Orbit does): the approval from before is
      // not shown again, it is asked again, and a pass lists it
      expect(await inNewFor(art(id))).toHaveLength(0);
      await reconcileMissing(500, at(3000));
      expect(await answer(art(id), 2)).toMatchObject({ accepted: true });
      expect(await inNewFor(art(id))).toHaveLength(1);
      await prisma.artifact.update({ where: { id }, data: { expiresAt: at(-1) } });
      expect(await inNew()).not.toContainEqual(expect.objectContaining({ subjectId: id }));
    });
  });

  describe('what a check may do', () => {
    it('a pass lists it in New, a fixed reason holds it back, a different code is refused, and the maker reads the reason in both languages', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      await expect(answer(art(id), 2, { kind: 'needs_changes', reason: 'free text from a model' as never })).rejects.toMatchObject({ code: 'invalid_reason' });
      expect(await answer(art(id), 2, { kind: 'needs_changes', reason: 'does_not_load' })).toEqual({ accepted: true, state: 'needs_changes' });
      const status = await readArtifactDiscover(id, viewer(sara), ctx());
      expect(status.discover).toMatchObject({ state: 'needs_changes', version: 2, reason: { code: 'does_not_load' } });
      expect(status.discover.reason?.en).toMatch(/\S/);
      expect(status.discover.reason?.ar).toMatch(/\S/);
      expect(await inNewFor(art(id))).toHaveLength(0);
      // Needs changes waits for a new version
      await publishArtifact(id, viewer(sara), { version: 3 }, ctx());
      expect(await listing(art(id), 3)).toMatchObject({ state: 'checking' });
    });

    it('an answer is taken once: the same one again is stale', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      const one = await listing(art(id), 2);
      expect(await acceptCheckResult({ listingId: one!.id, epoch: one!.epoch, outcome: passes() }, NOW)).toMatchObject({ accepted: true });
      expect(await acceptCheckResult({ listingId: one!.id, epoch: one!.epoch, outcome: { kind: 'cant_verify', reason: 'too_large' } }, NOW)).toEqual({ accepted: false, why: 'stale' });
      expect(await stateOf(art(id), 2)).toBe('on_discover');
    });

    it('cannot be verified yet: asked again later with a new epoch, so the earlier question can never land', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      const first = await listing(art(id), 2);
      expect(await answer(art(id), 2, { kind: 'cant_verify', reason: 'coverage_missing' })).toEqual({ accepted: true, state: 'cant_verify' });
      expect(await recheckListing(first!.id, NOW)).toBe(true);
      expect(await listing(art(id), 2)).toMatchObject({ state: 'checking', epoch: first!.epoch + 1 });
      // A listing that needs changes is not asked again
      expect(await answer(art(id), 2, { kind: 'needs_changes', reason: 'policy' })).toMatchObject({ accepted: true });
      expect(await recheckListing(first!.id, NOW)).toBe(false);
    });

    it('never grants a Pick: a pass leaves a template unpicked, and a new version takes a pick away', async () => {
      const brick = await createBrick({ ownerId: sara.id, name: 'Pick Brick', description: 'Keeps recipes', characterTextureId: 'brick-red', chatInstructions: 'Keep my recipes.', hello: 'Hi' });
      try {
        const template = await share(brick.id, sara);
        await setTemplateDiscover(brick.id, sara.id, { on: true });
        await answer(tpl(template), 1);
        expect((await prisma.brickTemplate.findUniqueOrThrow({ where: { id: template } })).pickedAt).toBeNull();
        await prisma.brickTemplate.update({ where: { id: template }, data: { pickedAt: NOW, pickedById: sara.id } });
        await prisma.bot.update({ where: { id: brick.id }, data: { chatInstructions: 'Keep my recipes, and my menus.' } });
        await share(brick.id, sara);
        expect((await prisma.brickTemplate.findUniqueOrThrow({ where: { id: template } })).pickedAt).toBeNull();
        expect(await stateOf(tpl(template), 1)).toBe('off');
        expect(await stateOf(tpl(template), 2)).toBe('checking');
      } finally {
        await dropBricks({ where: { id: brick.id } });
      }
    });
  });

  describe('Brick templates', () => {
    const makeBrick = (name: string) => createBrick({ ownerId: sara.id, name, description: 'Keeps recipes', characterTextureId: 'brick-red', chatInstructions: 'Keep my recipes.', hello: 'Hi' });

    it('follow the same rules: a new share is a new check, stopping and a narrower audience take it off, a Brick that waits deleted is not on Discover and Undo checks it again', async () => {
      const brick = await makeBrick('Recipe Brick');
      try {
        const template = await share(brick.id, sara);
        expect((await setTemplateDiscover(brick.id, sara.id, { on: true }))?.state).toBe('checking');
        expect(await answer(tpl(template), 1)).toMatchObject({ accepted: true });
        expect((await inNew()).filter((one) => one.kind === 'brick_template' && one.subjectId === template)).toHaveLength(1);

        // Same content again: no new version, nothing changes
        await share(brick.id, sara);
        expect(await stateOf(tpl(template), 1)).toBe('on_discover');

        // A new version: the old one leaves at once
        await prisma.bot.update({ where: { id: brick.id }, data: { chatInstructions: 'Keep my recipes and menus.' } });
        await share(brick.id, sara);
        expect(await listing(tpl(template), 1)).toMatchObject({ state: 'off', reasonCode: 'new_version' });
        expect(await stateOf(tpl(template), 2)).toBe('checking');
        expect(await answer(tpl(template), 2)).toMatchObject({ accepted: true });

        // Only for people with the link: not a candidate
        await share(brick.id, sara, { audience: 'link' });
        expect(await listing(tpl(template), 2)).toMatchObject({ state: 'off', reasonCode: 'access_narrowed' });
        await share(brick.id, sara, { audience: 'everyone' });
        const back = await listing(tpl(template), 2);
        expect(back).toMatchObject({ state: 'checking' });
        expect(back!.epoch).toBe(2);
        expect(await answer(tpl(template), 2)).toMatchObject({ accepted: true });

        // Stop sharing
        await stopSharing(brick.id, sara.id);
        expect(await listing(tpl(template), 2)).toMatchObject({ state: 'off', reasonCode: 'unpublished' });
        await share(brick.id, sara);
        expect(await stateOf(tpl(template), 2)).toBe('checking');
        expect(await answer(tpl(template), 2)).toMatchObject({ accepted: true });

        // The Brick waits deleted: off at once; Undo gives a new check, not the listing back
        await deleteBrick(brick.id, sara.id, NOW);
        expect(await listing(tpl(template), 2)).toMatchObject({ state: 'off', reasonCode: 'unavailable' });
        expect((await inNew()).some((one) => one.kind === 'brick_template' && one.subjectId === template)).toBe(false);
        await undoBrickDelete(brick.id, sara.id, NOW);
        expect(await stateOf(tpl(template), 2)).toBe('checking');
      } finally {
        await dropBricks({ where: { id: brick.id } });
      }
    });

    it('is the owner’s alone, and only for a Brick that was shared', async () => {
      const brick = await makeBrick('Unshared Brick');
      try {
        expect(await setTemplateDiscover(brick.id, sara.id, { on: true })).toBeNull();
        const template = await share(brick.id, sara);
        expect(template).toBeTruthy();
        expect(await setTemplateDiscover(brick.id, omar.id, { on: true })).toBeNull();
        expect(await prisma.discoverItem.count({ where: { brickTemplateId: template } })).toBe(0);
        // Through the route too
        (getSessionUser as jest.Mock).mockResolvedValue({ id: omar.id, email: omar.email, name: 'x', isSuperAdmin: false });
        const refused = await putTemplateDiscover(call('PUT', `/api/bricks/${brick.id}/template/discover`, { on: true }), { params: Promise.resolve({ id: brick.id }) });
        expect(refused.status).toBe(404);
        (getSessionUser as jest.Mock).mockResolvedValue({ id: sara.id, email: sara.email, name: 'x', isSuperAdmin: false });
        const bad = await putTemplateDiscover(call('PUT', `/api/bricks/${brick.id}/template/discover`, { on: 'yes' }), { params: Promise.resolve({ id: brick.id }) });
        expect(bad.status).toBe(400);
        const ok = await putTemplateDiscover(call('PUT', `/api/bricks/${brick.id}/template/discover`, { on: true }), { params: Promise.resolve({ id: brick.id }) });
        expect(ok.status).toBe(200);
        expect((await ok.json()).discover).toMatchObject({ on: true, state: 'checking' });
      } finally {
        await dropBricks({ where: { id: brick.id } });
      }
    });
  });

  describe('what a review found (Opus read of #1098)', () => {
    it('H1: publishing the listed version again after a rename is a new check of the title that will be shown, and until it passes it is not in any list', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishAndList(id, sara, 2);
      const before = await listing(art(id), 2);
      expect(before!.shownTitle).toBe('Quest board');
      await prisma.artifact.update({ where: { id }, data: { title: 'A different title' } });
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      const after = await listing(art(id), 2);
      expect(after).toMatchObject({ state: 'checking', shownTitle: 'A different title', listedAt: null });
      expect(after!.epoch).toBe(before!.epoch + 1);
      expect(await inNewFor(art(id))).toHaveLength(0);
      // The answer to the question about the old title cannot land
      expect(await acceptCheckResult({ listingId: before!.id, epoch: before!.epoch, outcome: passes() }, NOW)).toEqual({ accepted: false, why: 'stale' });
      expect(await answer(art(id), 2)).toMatchObject({ accepted: true });
      expect(await inNewFor(art(id))).toHaveLength(1);
      // Whatever a list is built from, a title that is not the one that was checked is never shown
      await prisma.artifact.update({ where: { id }, data: { publishedTitle: 'Changed by hand' } });
      expect(await inNewFor(art(id))).toHaveLength(0);
    });

    it('H1: the first publish of an older version is checked under the title visitors will see', async () => {
      const id = await artifact(sara);
      await prisma.artifact.update({ where: { id }, data: { title: 'Newest title' } });
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishArtifact(id, viewer(sara), { version: 1 }, ctx());
      expect((await listChecking(500)).find((one) => one.subjectId === id)).toMatchObject({ version: 1, shownTitle: 'Newest title' });
    });

    it('M1: a version that needs changes is not asked again by turning Off and On, unpublishing, narrowing, or a re-check; only a new version, a changed title or Universe lifts it', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      await answer(art(id), 2, { kind: 'needs_changes', reason: 'policy' });
      const held = await listing(art(id), 2);
      for (const step of [
        () => setArtifactDiscover(id, viewer(sara), { on: false }, ctx()).then(() => setArtifactDiscover(id, viewer(sara), { on: true }, ctx())),
        () => unpublishArtifact(id, viewer(sara), ctx()).then(() => publishArtifact(id, viewer(sara), { version: 2 }, ctx())),
        () => setSharing(id, viewer(sara), { openScope: 'chat' }, ctx()).then(() => setSharing(id, viewer(sara), { openScope: 'link' }, ctx())).then(() => publishArtifact(id, viewer(sara), { version: 2 }, ctx())),
      ]) {
        await step();
        expect(await listing(art(id), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy', epoch: held!.epoch });
        expect((await listChecking(500)).some((one) => one.subjectId === id)).toBe(false);
      }
      expect(await recheckListing(held!.id, NOW)).toBe(false);
      // A new version is a new question; so is going back to this one only if its title changed
      await publishArtifact(id, viewer(sara), { version: 3 }, ctx());
      expect(await stateOf(art(id), 3)).toBe('checking');
      await prisma.artifact.update({ where: { id }, data: { title: 'Fixed title' } });
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      expect(await listing(art(id), 2)).toMatchObject({ state: 'checking', heldReason: null, shownTitle: 'Fixed title' });
    });

    it('M1/L8: a version that keeps coming back waits longer each time before the engine is asked, and only so many switches an hour are allowed', async () => {
      const id = await artifact(sara);
      const when = new Date();
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx(when));
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx(when));
      // Asks 1 and 2 are immediate; the third waits a minute, the fourth two
      for (let round = 0; round < 3; round++) {
        await setArtifactDiscover(id, viewer(sara), { on: false }, ctx(when));
        await setArtifactDiscover(id, viewer(sara), { on: true }, ctx(when));
      }
      const waiting = await listing(art(id), 2);
      expect(waiting).toMatchObject({ state: 'checking', epoch: 4 });
      expect(waiting!.checkQueuedAt!.getTime()).toBe(when.getTime() + 2 * 60_000);
      expect((await listChecking(500, new Date(when.getTime() + 60_000))).some((one) => one.subjectId === id)).toBe(false);
      expect((await listChecking(500, new Date(when.getTime() + 2 * 60_000))).some((one) => one.subjectId === id)).toBe(true);
      // The twelve-an-hour limit
      let refused: unknown;
      for (let round = 0; round < MAX_SWITCHES_PER_HOUR; round++) {
        try {
          await setArtifactDiscover(id, viewer(sara), { on: round % 2 === 0 ? false : true }, ctx(when));
        } catch (error) {
          refused = error;
          break;
        }
      }
      expect(refused).toMatchObject({ code: 'too_many_changes', status: 429 });
    });

    it('M2: a Pick lands only on the version the admin looked at', async () => {
      const brick = await createBrick({ ownerId: sara.id, name: 'Pick race', description: 'Keeps recipes', characterTextureId: 'brick-red', chatInstructions: 'Keep my recipes.', hello: 'Hi' });
      try {
        const template = await share(brick.id, sara);
        expect(await pickTemplate(template, omar.id, true)).toBe('changed');
        expect(await pickTemplate(template, omar.id, true, 2)).toBe('changed');
        expect(await pickTemplate(template, omar.id, true, 1)).toBe('ok');
        // The maker shares a new version while the admin is still looking at version 1
        await prisma.bot.update({ where: { id: brick.id }, data: { chatInstructions: 'Keep my recipes and menus.' } });
        await share(brick.id, sara);
        expect(await pickTemplate(template, omar.id, true, 1)).toBe('changed');
        expect((await prisma.brickTemplate.findUniqueOrThrow({ where: { id: template } })).pickedAt).toBeNull();
        expect(await pickTemplate(template, omar.id, true, 2)).toBe('ok');
        // Taking a Pick off needs no version
        expect(await pickTemplate(template, omar.id, false)).toBe('ok');
      } finally {
        await dropBricks({ where: { id: brick.id } });
      }
    });

    it('L1: someone who may not see an unpublished Public page is told "not found", as publishing tells them', async () => {
      const id = await artifact(sara, { openScope: 'public' });
      await expect(setArtifactDiscover(id, viewer(omar), { on: true }, ctx())).rejects.toMatchObject({ status: 404, code: 'not_found' });
      await expect(readArtifactDiscover(id, viewer(omar), ctx())).rejects.toMatchObject({ status: 404 });
      await expect(publishArtifact(id, viewer(omar), {}, ctx())).rejects.toMatchObject({ status: 404 });
      expect(await prisma.discoverItem.count({ where: { artifactId: id } })).toBe(0);
    });

    it('L2: a version published by something that skipped the step is never reported as "Checking" with nothing queued: the item is brought in line', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      await prisma.artifact.update({ where: { id }, data: { publishedVersion: 3 } });
      expect(await listing(art(id), 3)).toBeUndefined();
      const status = await readArtifactDiscover(id, viewer(sara), ctx());
      expect(status.discover).toMatchObject({ state: 'checking', version: 3 });
      expect(await listing(art(id), 3)).toMatchObject({ state: 'checking' });
      expect(await stateOf(art(id), 2)).toBe('off');
      // The engine's own read does the same for items nobody asked about
      const other = await artifact(sara);
      await setArtifactDiscover(other, viewer(sara), { on: true }, ctx());
      await prisma.artifact.update({ where: { id: other }, data: { publishedVersion: 2, publishedTitle: 'Quest board' } });
      expect((await listChecking(500)).find((one) => one.subjectId === other)).toMatchObject({ version: 2 });
    });

    it('L3 and L4: the seeded shelves can be saved again, and one word never leads to two shelves', async () => {
      const games = (await listShelves()).find((one) => one.slug === 'games')!;
      expect(games.artifactsOnly).toBe(true);
      // Saving a shelf again with the word that is its own slug works (a shelf of its own for it: every save of the seeded one writes a line of the
      // log that no run of this suite would take away)
      const own = await newShelf('Resaved');
      await updateShelf(own.id, { aliases: [own.slug] }, null);
      await updateShelf(own.id, { aliases: [own.slug, 'resaved-word'] }, null);
      await updateShelf(own.id, { aliases: [own.slug] }, null);
      expect((await listShelves()).find((one) => one.id === own.id)?.aliases).toEqual([own.slug]);
      await expect(createShelf({ slug: 'play', labelEn: 'Play', labelAr: 'x', aliases: [] }, null)).rejects.toMatchObject({ code: 'slug_taken' });
    });

    it('L5: an answer that is not one of the three shapes is refused', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      const one = await listing(art(id), 2);
      for (const outcome of [{ kind: 'on_discover' }, { kind: 'off' }, {}, null, { kind: 'pass', shelfId: 5 }]) {
        await expect(acceptCheckResult({ listingId: one!.id, epoch: one!.epoch, outcome: outcome as never }, NOW)).rejects.toMatchObject({ status: 422 });
      }
      expect(await stateOf(art(id), 2)).toBe('checking');
    });

    it('L6: Brick templates never sit on Games, whoever chooses', async () => {
      const games = await shelf('games');
      const other = await shelf('other');
      const brick = await createBrick({ ownerId: sara.id, name: 'Not a game', description: 'Keeps recipes', characterTextureId: 'brick-red', chatInstructions: 'Keep my recipes.', hello: 'Hi' });
      try {
        const template = await share(brick.id, sara);
        await expect(setTemplateDiscover(brick.id, sara.id, { on: true, shelf: { shelfId: games } })).rejects.toMatchObject({ code: 'shelf_not_for_templates' });
        const status = await setTemplateDiscover(brick.id, sara.id, { on: true, shelf: { shelfId: other } });
        await expect(lockShelf(status!.itemId!, games, sara.id, NOW)).rejects.toMatchObject({ code: 'shelf_not_for_templates' });
        await expect(answer(tpl(template), 1, passes(games))).rejects.toMatchObject({ code: 'shelf_not_for_templates' });
        expect(await stateOf(tpl(template), 1)).toBe('checking');
        // An artifact may
        const id = await artifact(sara);
        await setArtifactDiscover(id, viewer(sara), { on: true, shelf: { shelfId: games } as never }, ctx());
        expect((await discoverStatus(art(id))).shelf.chosen).toBe(games);
      } finally {
        await dropBricks({ where: { id: brick.id } });
      }
    });

    it('L7: Universe takes a version off with a fixed reason; a pending check cannot put it back; it stays held through Off and On; lifting it checks again; a new version is a new question', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishAndList(id, sara, 2);
      const listed = await listing(art(id), 2);
      expect(await holdListing(listed!.id, 'policy', omar.id, NOW)).toBe(true);
      expect(await listing(art(id), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy', listedAt: null });
      expect(await inNewFor(art(id))).toHaveLength(0);
      expect(await acceptCheckResult({ listingId: listed!.id, epoch: listed!.epoch, outcome: passes() }, NOW)).toEqual({ accepted: false, why: 'stale' });
      await setArtifactDiscover(id, viewer(sara), { on: false }, ctx());
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      expect(await listing(art(id), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });
      const events = await prisma.discoverEvent.findMany({ where: { listingId: listed!.id, actorId: omar.id } });
      expect(events.length).toBeGreaterThan(0);
      await expect(holdListing(listed!.id, 'because I said so' as never, omar.id, NOW)).rejects.toMatchObject({ status: 422 });
      expect(await releaseHold(listed!.id, omar.id, NOW)).toBe(true);
      expect(await listing(art(id), 2)).toMatchObject({ state: 'checking', heldReason: null });
      expect(await releaseHold(listed!.id, omar.id, NOW)).toBe(false);
      // A version that is off can be held too: it does not come back listed
      await publishArtifact(id, viewer(sara), { version: 3 }, ctx());
      expect(await holdListing(listed!.id, 'cover_mismatch', omar.id, NOW)).toBe(false);
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      expect(await listing(art(id), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'cover_mismatch' });
    });

    it('M3: Universe’s hold is on the item: a rename and republish, a new version, and Off and On never lift it, and no check is asked; only Universe lifts it', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishAndList(id, sara, 2);
      const listed = await listing(art(id), 2);
      await holdListing(listed!.id, 'policy', omar.id, NOW);
      // The maker renames in a draft and publishes the same version again
      await prisma.artifact.update({ where: { id }, data: { title: 'Quest board, new name' } });
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx(at(1)));
      expect(await listing(art(id), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy', shownTitle: 'Quest board, new name' });
      expect((await listChecking(100, at(60))).some((one) => one.listingId === listed!.id)).toBe(false);
      // A new version
      await publishArtifact(id, viewer(sara), { version: 3 }, ctx(at(2)));
      expect(await listing(art(id), 3)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });
      expect(await listing(art(id), 2)).toMatchObject({ state: 'off' });
      expect((await listChecking(100, at(60))).some((one) => one.subjectId === id)).toBe(false);
      const three = await listing(art(id), 3);
      expect(await acceptCheckResult({ listingId: three!.id, epoch: three!.epoch, outcome: passes() }, at(3))).toEqual({ accepted: false, why: 'stale' });
      // Off and On
      await setArtifactDiscover(id, viewer(sara), { on: false }, ctx(at(3)));
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx(at(4)));
      expect(await listing(art(id), 3)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });
      expect(await inNewFor(art(id))).toHaveLength(0);
      // Universe lifts it: a new check of what is published now, which can then pass
      expect(await releaseHold(listed!.id, omar.id, at(5))).toBe(true);
      expect(await listing(art(id), 3)).toMatchObject({ state: 'checking' });
      expect((await prisma.discoverItem.findFirstOrThrow({ where: { artifactId: id } })).universeHold).toBeNull();
      expect(await answer(art(id), 3)).toMatchObject({ accepted: true, state: 'on_discover' });
    });

    it('M4: a copy of a held page is held too, one made after and one that was already listed, and releasing the page frees its copies', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishAndList(id, sara, 3);
      // A copy that was already listed before the hold
      const early = await artifact(omar);
      await prisma.artifact.update({ where: { id: early }, data: { copiedFromId: id } });
      await setArtifactDiscover(early, viewer(omar), { on: true }, ctx());
      await publishAndList(early, omar, 2);
      expect(await inNewFor(art(early))).toHaveLength(1);
      await holdListing((await listing(art(id), 3))!.id, 'policy', omar.id, NOW);
      expect(await listing(art(early), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });
      expect(await inNewFor(art(early))).toHaveLength(0);
      // A copy made after the hold, and a copy of a copy
      const late = await artifact(omar);
      await prisma.artifact.update({ where: { id: late }, data: { copiedFromId: early } });
      await setArtifactDiscover(late, viewer(omar), { on: true }, ctx());
      await publishArtifact(late, viewer(omar), { version: 2 }, ctx(at(1)));
      expect(await listing(art(late), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });
      expect((await listChecking(100, at(60))).some((one) => one.subjectId === late || one.subjectId === early)).toBe(false);
      // Universe releases the page: its copies are new questions again
      expect(await releaseHold((await listing(art(id), 3))!.id, omar.id, at(2))).toBe(true);
      expect(await stateOf(art(early), 2)).toBe('checking');
      expect(await stateOf(art(late), 2)).toBe('checking');
    });

    it('M4: a Brick with the same content as a held template is held too, and is freed when the template is', async () => {
      const make = () => createBrick({ ownerId: sara.id, name: 'Twin Brick', description: 'Keeps recipes', characterTextureId: 'brick-red', chatInstructions: 'Keep my recipes.', hello: 'Hi' });
      const first = await make();
      const second = await make();
      try {
        const one = await share(first.id, sara);
        await setTemplateDiscover(first.id, sara.id, { on: true });
        expect(await answer(tpl(one), 1)).toMatchObject({ accepted: true });
        await holdListing((await listing(tpl(one), 1))!.id, 'policy', omar.id, NOW);
        const two = await share(second.id, sara);
        const hashes = await prisma.brickTemplateVersion.findMany({ where: { templateId: { in: [one, two] } }, select: { contentHash: true } });
        expect(new Set(hashes.map((row) => row.contentHash)).size).toBe(1);
        await setTemplateDiscover(second.id, sara.id, { on: true });
        expect(await listing(tpl(two), 1)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });
        expect(await releaseHold((await listing(tpl(one), 1))!.id, omar.id, at(1))).toBe(true);
        expect(await stateOf(tpl(two), 1)).toBe('checking');
      } finally {
        await dropBricks({ where: { id: { in: [first.id, second.id] } } });
      }
    });

    it('M5: deleting the held original frees nothing: its copies stay held, and Universe lifts it from a copy', async () => {
      const original = await artifact(sara);
      await setArtifactDiscover(original, viewer(sara), { on: true }, ctx());
      await publishAndList(original, sara, 3);
      await holdListing((await listing(art(original), 3))!.id, 'policy', omar.id, NOW);
      const copy = await artifact(omar);
      await prisma.artifact.update({ where: { id: copy }, data: { copiedFromId: original } });
      await setArtifactDiscover(copy, viewer(omar), { on: true }, ctx());
      await publishArtifact(copy, viewer(omar), { version: 2 }, ctx(at(1)));
      expect(await stateOf(art(copy), 2)).toBe('needs_changes');
      // A copy of the copy, made when the copy is gone too, is still held through the original's id
      await deleteArtifact(original, viewer(sara), ctx(at(2)));
      await setArtifactDiscover(copy, viewer(omar), { on: false }, ctx(at(3)));
      await setArtifactDiscover(copy, viewer(omar), { on: true }, ctx(at(4)));
      expect(await listing(art(copy), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });
      expect((await listChecking(100, at(60))).some((one) => one.subjectId === copy)).toBe(false);
      expect(await inNewFor(art(copy))).toHaveLength(0);
      // Nobody can release the deleted original, so Universe lifts it from the copy
      expect(await releaseHold((await listing(art(copy), 2))!.id, omar.id, at(5))).toBe(true);
      expect(await stateOf(art(copy), 2)).toBe('checking');
      expect(await answer(art(copy), 2)).toMatchObject({ accepted: true, state: 'on_discover' });
    });

    it('M6: a chain of copies longer than the limit is held (it fails closed), and a copy that outlived a failed hold is in no list (L15)', async () => {
      const root = await artifact(sara);
      let parent = root;
      for (let depth = 0; depth < 101; depth++) {
        const made = await prisma.artifact.create({ data: { ownerId: omar.id, makerBotId: `bot-${tag}`, makerName: 'Maker', title: 'Deep copy', kind: 'page', openScope: 'link', latestVersion: 1, copiedFromId: parent } });
        parent = made.id;
      }
      const deep = await artifact(omar);
      await prisma.artifact.update({ where: { id: deep }, data: { copiedFromId: parent } });
      await setArtifactDiscover(deep, viewer(omar), { on: true }, ctx());
      await publishArtifact(deep, viewer(omar), { version: 2 }, ctx(at(1)));
      expect(await listing(art(deep), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });

      // L15: a copy that is already listed while its original gets a hold the copy has not heard about yet (the step that tells it failed)
      const original = await artifact(sara);
      await setArtifactDiscover(original, viewer(sara), { on: true }, ctx());
      await publishAndList(original, sara, 2);
      const copy = await artifact(omar);
      await prisma.artifact.update({ where: { id: copy }, data: { copiedFromId: original } });
      await setArtifactDiscover(copy, viewer(omar), { on: true }, ctx());
      await publishAndList(copy, omar, 2);
      expect(await inNewFor(art(copy))).toHaveLength(1);
      await prisma.discoverHold.create({ data: { kind: 'artifact', key: original, sourceId: original, reason: 'policy' } });
      expect(await stateOf(art(copy), 2)).toBe('on_discover');
      expect(await inNewFor(art(copy))).toHaveLength(0);
      await prisma.discoverHold.deleteMany({ where: { sourceId: original } });
      expect(await inNewFor(art(copy))).toHaveLength(1);
    });

    it('M4/M5: a Brick with the same content stays held after the held template is purged, and is lifted from the new Brick', async () => {
      const make = () => createBrick({ ownerId: sara.id, name: 'Purge twin', description: 'Keeps recipes', characterTextureId: 'brick-red', chatInstructions: 'Keep my recipes.', hello: 'Hi' });
      const first = await make();
      const second = await make();
      try {
        const one = await share(first.id, sara);
        await setTemplateDiscover(first.id, sara.id, { on: true });
        await holdListing((await listing(tpl(one), 1))!.id, 'policy', omar.id, NOW);
        await dropBricks({ where: { id: first.id } });
        const two = await share(second.id, sara);
        await setTemplateDiscover(second.id, sara.id, { on: true });
        expect(await listing(tpl(two), 1)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });
        expect(await releaseHold((await listing(tpl(two), 1))!.id, omar.id, at(1))).toBe(true);
        expect(await stateOf(tpl(two), 1)).toBe('checking');
      } finally {
        await dropBricks({ where: { id: { in: [first.id, second.id] } } });
      }
    });

    it('M7: deleting a page in the middle of a chain of copies does not break it, whether it goes before or after the hold', async () => {
      for (const deleteBeforeHold of [true, false]) {
        const a = await artifact(sara);
        await setArtifactDiscover(a, viewer(sara), { on: true }, ctx());
        await publishAndList(a, sara, 2);
        // The real copy paths record where a copy comes from
        const b = (await copyArtifact(a, viewer(omar), null, ctx())).artifact.id;
        const c = (await copyArtifact(b, viewer(omar), null, ctx())).artifact.id;
        expect((await prisma.artifact.findUniqueOrThrow({ where: { id: c } })).copyAncestors).toEqual([a, b]);
        const holdIt = async () => holdListing((await prisma.discoverListing.findFirstOrThrow({ where: { item: { artifactId: a } } })).id, 'policy', omar.id, NOW);
        if (!deleteBeforeHold) await holdIt();
        await dropPage({ where: { id: b } });
        if (deleteBeforeHold) await holdIt();
        // The last copy is published and turned On
        await prisma.artifact.update({ where: { id: c }, data: { openScope: 'link' } });
        await setArtifactDiscover(c, viewer(omar), { on: true }, ctx(at(1)));
        await publishArtifact(c, viewer(omar), {}, ctx(at(2)));
        expect(await listing(art(c), 1)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });
        expect(await inNewFor(art(c))).toHaveLength(0);
        // L16: releasing the original frees the copy of the deleted copy too
        expect(await releaseHold((await prisma.discoverListing.findFirstOrThrow({ where: { item: { artifactId: a } } })).id, omar.id, at(3))).toBe(true);
        expect(await stateOf(art(c), 1)).toBe('checking');
      }
    });

    it('L17/I18: a chain of exactly the limit and a chain that comes back to itself are treated the same way by reconcile and by the list', async () => {
      const looped = await artifact(omar);
      await prisma.artifact.update({ where: { id: looped }, data: { copiedFromId: looped } });
      await setArtifactDiscover(looped, viewer(omar), { on: true }, ctx());
      await publishArtifact(looped, viewer(omar), { version: 2 }, ctx(at(1)));
      expect(await listing(art(looped), 2)).toMatchObject({ state: 'needs_changes' });
      expect(await inNewFor(art(looped))).toHaveLength(0);
      // A listing that was passing when its chain grew past the limit (or came back to itself) without anyone reconciling: the stored row stays
      // as it was, and the list leaves it out anyway
      const stale = await artifact(omar);
      await setArtifactDiscover(stale, viewer(omar), { on: true }, ctx());
      await publishAndList(stale, omar, 2);
      expect(await inNewFor(art(stale))).toHaveLength(1);
      await prisma.artifact.update({ where: { id: stale }, data: { copyAncestors: Array.from({ length: 101 }, (_, n) => `gone-${tag}-${n}`) } });
      expect(await stateOf(art(stale), 2)).toBe('on_discover');
      expect(await inNewFor(art(stale))).toHaveLength(0);
      const cycle = await artifact(omar);
      await setArtifactDiscover(cycle, viewer(omar), { on: true }, ctx());
      await publishAndList(cycle, omar, 2);
      await prisma.artifact.update({ where: { id: cycle }, data: { copiedFromId: cycle } });
      expect(await stateOf(art(cycle), 2)).toBe('on_discover');
      expect(await inNewFor(art(cycle))).toHaveLength(0);
      // Exactly 100 ancestors: held by both
      const edge = await artifact(omar);
      await prisma.artifact.update({ where: { id: edge }, data: { copyAncestors: Array.from({ length: 101 }, (_, n) => `gone-${tag}-${n}`) } });
      await setArtifactDiscover(edge, viewer(omar), { on: true }, ctx());
      await publishArtifact(edge, viewer(omar), { version: 2 }, ctx(at(1)));
      expect(await listing(art(edge), 2)).toMatchObject({ state: 'needs_changes' });
      const fine = await artifact(omar);
      await prisma.artifact.update({ where: { id: fine }, data: { copyAncestors: Array.from({ length: 100 }, (_, n) => `gone-${tag}-${n}`) } });
      await setArtifactDiscover(fine, viewer(omar), { on: true }, ctx());
      await publishAndList(fine, omar, 2);
      expect(await inNewFor(art(fine))).toHaveLength(1);
    });

    it('L18/L19: the migration fills in the ancestors of copies made before it (oldest first, at most 101 kept), so a deleted middle page breaks nothing for them either; new copies keep at most 101', async () => {
      const sql = readFileSync(join(process.cwd(), 'prisma/migrations/20261211100000_discover_listing_core/migration.sql'), 'utf8');
      const backfill = sql.slice(sql.indexOf('-- backfill:start') + '-- backfill:start'.length, sql.indexOf('-- backfill:end'));
      // The unmodified migration SQL, run on a scratch table in a schema of its own that is dropped inside the same transaction
      // (it never touches the real artifacts, whatever else is in the database)
      const backfilled = async (rows: Array<{ id: string; from: string | null; ancestors?: string[] }>): Promise<Map<string, string[]>> => {
        const schema = `backfill_${tag}_${randomUUID().slice(0, 6)}`;
        return prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
          await tx.$executeRawUnsafe(`SET LOCAL search_path TO "${schema}"`);
          await tx.$executeRawUnsafe('CREATE TABLE "artifacts" ("id" TEXT PRIMARY KEY, "copied_from_id" TEXT, "copy_ancestors" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[])');
          for (const row of rows) await tx.$executeRawUnsafe('INSERT INTO "artifacts" ("id", "copied_from_id", "copy_ancestors") VALUES ($1, $2, $3::text[])', row.id, row.from, row.ancestors ?? []);
          await tx.$executeRawUnsafe(backfill);
          const after = await tx.$queryRawUnsafe<Array<{ id: string; copy_ancestors: string[] }>>('SELECT "id", "copy_ancestors" FROM "artifacts"');
          await tx.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
          return new Map(after.map((row) => [row.id, row.copy_ancestors]));
        });
      };
      const a = await artifact(sara);
      const b = await artifact(omar);
      const c = await artifact(omar);
      // Made before the column existed: only copied_from_id is there. b's original (a) is a page of its own; c was copied from b
      const first = await backfilled([{ id: 'a', from: null }, { id: 'b', from: 'a' }, { id: 'c', from: 'b' }]);
      expect(first.get('c')).toEqual(['a', 'b']);
      expect(first.get('b')).toEqual(['a']);
      expect(first.get('a')).toEqual([]);
      // Run again after the middle page is gone: what was filled in stays
      const kept = await backfilled([{ id: 'a', from: null }, { id: 'c', from: 'gone', ancestors: ['a', 'gone', 'b'] }]);
      expect(kept.get('c')).toEqual(['a', 'gone', 'b']);
      // A chain deeper than the limit keeps 101 entries
      const deep = await backfilled(Array.from({ length: 106 }, (_, n) => ({ id: `p${n}`, from: n === 0 ? null : `p${n - 1}` })));
      expect(deep.get('p105')).toHaveLength(101);
      expect(deep.get('p105')![100]).toBe('p104');
      expect(await ancestorsFor(prisma, { id: 'x', copiedFromId: null, copyAncestors: Array.from({ length: 150 }, (_, n) => `p${n}`) })).toHaveLength(101);
      // The real rows: c was copied from b, b from a (as the backfill would have recorded them)
      await prisma.artifact.update({ where: { id: b }, data: { copiedFromId: a, copyAncestors: [a] } });
      await prisma.artifact.update({ where: { id: c }, data: { copiedFromId: b, copyAncestors: [a, b] } });
      // Deleting b leaves c held through a, for a copy made before this release
      await setArtifactDiscover(a, viewer(sara), { on: true }, ctx());
      await publishAndList(a, sara, 2);
      await holdListing((await prisma.discoverListing.findFirstOrThrow({ where: { item: { artifactId: a } } })).id, 'policy', omar.id, NOW);
      await dropPage({ where: { id: b } });
      await setArtifactDiscover(c, viewer(omar), { on: true }, ctx());
      await publishArtifact(c, viewer(omar), { version: 2 }, ctx(at(1)));
      expect(await listing(art(c), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });
    });

    it('I26: a copy made by the real copy function of a page 100 copies deep is 101 deep, and is held', async () => {
      const deep = await artifact(omar);
      await prisma.artifact.update({ where: { id: deep }, data: { copyAncestors: Array.from({ length: 100 }, (_, n) => `gone-${tag}-${n}`) } });
      const copy = (await copyArtifact(deep, viewer(omar), null, ctx())).artifact.id;
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id: copy } })).copyAncestors).toHaveLength(101);
      await prisma.artifact.update({ where: { id: copy }, data: { openScope: 'link' } });
      await setArtifactDiscover(copy, viewer(omar), { on: true }, ctx());
      await publishArtifact(copy, viewer(omar), {}, ctx(at(1)));
      expect(await listing(art(copy), 1)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });
      expect(await inNewFor(art(copy))).toHaveLength(0);
      // A copy of that copy still holds 101 entries (the oldest drop off), and is held too
      const again = (await copyArtifact(copy, viewer(omar), null, ctx())).artifact.id;
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id: again } })).copyAncestors).toHaveLength(101);
    });

    it('L10: the sweep leaves alone what it can do nothing for (a Brick that waits deleted), so it never takes the place of what needs it', async () => {
      const brick = await createBrick({ ownerId: sara.id, name: 'Sweep Brick', description: 'Keeps recipes', characterTextureId: 'brick-red', chatInstructions: 'Keep my recipes.', hello: 'Hi' });
      try {
        const template = await share(brick.id, sara);
        await setTemplateDiscover(brick.id, sara.id, { on: true });
        await deleteBrick(brick.id, sara.id, NOW);
        // A version published by something that skipped the step: the sweep brings it in line
        const id = await artifact(sara);
        await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
        await prisma.artifact.update({ where: { id }, data: { publishedVersion: 2, publishedTitle: 'Quest board' } });
        expect(await listings(art(id))).toHaveLength(0);
        expect(await reconcileMissing(500, NOW)).toBeGreaterThanOrEqual(1);
        expect(await stateOf(art(id), 2)).toBe('checking');
        // Everything it can fix is fixed; the deleted Brick's item is not looked at again
        expect(await reconcileMissing(500, NOW)).toBe(0);
        expect(await listings(tpl(template))).toHaveLength(1);
        expect(await stateOf(tpl(template), 1)).toBe('off');
      } finally {
        await dropBricks({ where: { id: brick.id } });
      }
    });

    it('L11: stopping a template and deleting its Brick wait for a Pick that is being made, and clear it', async () => {
      const brick = await createBrick({ ownerId: sara.id, name: 'Lock Brick', description: 'Keeps recipes', characterTextureId: 'brick-red', chatInstructions: 'Keep my recipes.', hello: 'Hi' });
      try {
        const template = await share(brick.id, sara);
        // A Pick that is being made: the lock is taken, the Pick is written inside the same step, and only then is the action asked to go
        const holdingLock = async (action: () => Promise<unknown>) => {
          let release!: () => void;
          let acquired!: () => void;
          const held = new Promise<void>((resolve) => (release = resolve));
          const got = new Promise<void>((resolve) => (acquired = resolve));
          const holder = prisma.$transaction(
            async (tx) => {
              await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`brick-template:${brick.id}`}))`;
              await tx.brickTemplate.update({ where: { id: template }, data: { pickedAt: new Date(), pickedById: omar.id } });
              acquired();
              await held;
            },
            { timeout: 20_000 },
          );
          await got;
          let done = false;
          const acting = action().then(() => (done = true));
          await new Promise((resolve) => setTimeout(resolve, 600));
          const waitedWhileHeld = !done;
          release();
          await holder;
          await acting;
          return waitedWhileHeld;
        };
        expect(await holdingLock(() => stopSharing(brick.id, sara.id))).toBe(true);
        // The Pick that was being made is cleared by the stop
        expect((await prisma.brickTemplate.findUniqueOrThrow({ where: { id: template } })).pickedAt).toBeNull();
        await share(brick.id, sara);
        // And a fresh Pick on the shared template is cleared by a delete the same way
        expect(await holdingLock(() => deleteBrick(brick.id, sara.id, NOW))).toBe(true);
        expect((await prisma.brickTemplate.findUniqueOrThrow({ where: { id: template } })).pickedAt).toBeNull();
      } finally {
        await dropBricks({ where: { id: brick.id } });
      }
    });

    it('L13: a maker who is banned from everywhere is in no list; a ban from one world does nothing; lifting it brings the listing back as it was', async () => {
      const id = await artifact(omar);
      await setArtifactDiscover(id, viewer(omar), { on: true }, ctx());
      await publishAndList(id, omar, 2);
      expect(await inNewFor(art(id))).toHaveLength(1);
      const world = await prisma.ban.create({ data: { userId: omar.id, worldId: null, universeId: null, isActive: true, reason: 'test' } });
      try {
        expect(await inNewFor(art(id))).toHaveLength(0);
        expect((await discoverStatus(art(id), NOW)).state).toBe('not_listed');
        await prisma.ban.update({ where: { id: world.id }, data: { isActive: false } });
        expect(await inNewFor(art(id))).toHaveLength(1);
        // A ban that ran out
        await prisma.ban.update({ where: { id: world.id }, data: { isActive: true, expiresAt: new Date(NOW.getTime() - 1000) } });
        expect(await inNewFor(art(id))).toHaveLength(1);
      } finally {
        await prisma.ban.delete({ where: { id: world.id } });
      }
      expect(await inNewFor(art(id))).toHaveLength(1);
    });

    it('L7: only a super admin holds or releases, through the routes', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      const one = await listing(art(id), 2);
      const params = { params: Promise.resolve({ id: one!.id }) };
      (getSessionUser as jest.Mock).mockResolvedValue({ id: sara.id, email: sara.email, name: 'x', isSuperAdmin: false });
      expect((await putHold(call('PUT', '/x', { reason: 'policy' }), params)).status).toBe(403);
      expect((await deleteHold(call('DELETE', '/x'), params)).status).toBe(403);
      const before = process.env.SUPER_ADMINS;
      process.env.SUPER_ADMINS = omar.email;
      (getSessionUser as jest.Mock).mockResolvedValue({ id: omar.id, email: omar.email, name: 'x', isSuperAdmin: true });
      try {
        expect((await putHold(call('PUT', '/x', { reason: 'free text' }), params)).status).toBe(400);
        expect((await putHold(call('PUT', '/x', { reason: 'policy' }), params)).status).toBe(200);
        expect(await stateOf(art(id), 2)).toBe('needs_changes');
        expect((await deleteHold(call('DELETE', '/x'), params)).status).toBe(200);
        expect(await stateOf(art(id), 2)).toBe('checking');
      } finally {
        if (before === undefined) delete process.env.SUPER_ADMINS;
        else process.env.SUPER_ADMINS = before;
      }
    });

    it('I3/I4/I5: a delete leaves its last line in the log, a missing artifact is "not found", and a reason can only be one of the fixed codes', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      const one = await listing(art(id), 2);
      await expect(prisma.discoverListing.update({ where: { id: one!.id }, data: { reasonCode: 'a sentence' } })).rejects.toThrow();
      const itemId = (await discoverStatus(art(id))).itemId!;
      await deleteArtifact(id, viewer(sara), ctx());
      const last = await prisma.discoverEvent.findMany({ where: { itemId, kind: 'listing' }, orderBy: { createdAt: 'desc' } });
      expect(last[0].data).toMatchObject({ to: 'off', reason: 'unavailable' });
      await expect(setOnDiscover(art(id), { on: true }, sara.id, NOW)).rejects.toMatchObject({ status: 404 });
    });

    it('I7: a Brick that waits deleted is no longer picked', async () => {
      const brick = await createBrick({ ownerId: sara.id, name: 'Picked then deleted', description: 'Keeps recipes', characterTextureId: 'brick-red', chatInstructions: 'Keep my recipes.', hello: 'Hi' });
      try {
        const template = await share(brick.id, sara);
        await pickTemplate(template, omar.id, true, 1);
        await deleteBrick(brick.id, sara.id, NOW);
        await undoBrickDelete(brick.id, sara.id, NOW);
        expect((await prisma.brickTemplate.findUniqueOrThrow({ where: { id: template } })).pickedAt).toBeNull();
      } finally {
        await dropBricks({ where: { id: brick.id } });
      }
    });
  });

  describe('what CodeRabbit found (first pass on #1098)', () => {
    const makeBrick = (name: string) => createBrick({ ownerId: sara.id, name, description: 'Keeps recipes', characterTextureId: 'brick-red', chatInstructions: 'Keep my recipes.', hello: 'Hi' });

    it('a reply lands only once its check is due: an early one is stale, the same reply on time is taken', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      const one = await listing(art(id), 2);
      expect(await acceptCheckResult({ listingId: one!.id, epoch: one!.epoch, outcome: passes() }, at(-1))).toEqual({ accepted: false, why: 'stale' });
      expect(await stateOf(art(id), 2)).toBe('checking');
      // A version that keeps coming back is not due for a while: it cannot be answered before then either
      for (let round = 0; round < 2; round++) {
        const current = await listing(art(id), 2);
        expect(await acceptCheckResult({ listingId: current!.id, epoch: current!.epoch, outcome: { kind: 'cant_verify', reason: 'coverage_missing' } }, answerTime(current!))).toMatchObject({ accepted: true });
        expect(await recheckListing(current!.id, NOW)).toBe(true);
      }
      const later = await listing(art(id), 2);
      expect(later!.epoch).toBe(3);
      expect(later!.checkQueuedAt!.getTime()).toBeGreaterThan(NOW.getTime());
      expect(await acceptCheckResult({ listingId: later!.id, epoch: later!.epoch, outcome: passes() }, NOW)).toEqual({ accepted: false, why: 'stale' });
      expect(await acceptCheckResult({ listingId: later!.id, epoch: later!.epoch, outcome: passes() }, at(10))).toMatchObject({ accepted: true });
    });

    it('turning it Off is always allowed, even at the limit; turning it On again is what waits', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      const item = await prisma.discoverItem.findFirstOrThrow({ where: { artifactId: id } });
      await prisma.discoverEvent.createMany({ data: Array.from({ length: MAX_SWITCHES_PER_HOUR }, () => ({ itemId: item.id, kind: 'setting', data: { on: true } })) });
      await expect(setArtifactDiscover(id, viewer(sara), { on: false }, ctx())).resolves.toMatchObject({ discover: { on: false } });
      await expect(setArtifactDiscover(id, viewer(sara), { on: true }, ctx())).rejects.toMatchObject({ status: 429, code: 'too_many_changes' });
    });

    it('an empty shelf id is not an answer', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      const one = await listing(art(id), 2);
      await expect(acceptCheckResult({ listingId: one!.id, epoch: one!.epoch, outcome: { kind: 'pass', shelfId: '' } }, answerTime(one!))).rejects.toMatchObject({ status: 422 });
      expect(await stateOf(art(id), 2)).toBe('checking');
    });

    it('a template held while Discover is Off still holds the content of its new version', async () => {
      const first = await makeBrick('Off twin');
      const second = await makeBrick('Off twin');
      try {
        const one = await share(first.id, sara);
        await setTemplateDiscover(first.id, sara.id, { on: true });
        expect(await answer(tpl(one), 1)).toMatchObject({ accepted: true });
        await holdListing((await listing(tpl(one), 1))!.id, 'policy', omar.id, NOW);
        await setTemplateDiscover(first.id, sara.id, { on: false });
        // A new version is shared while Discover is Off
        await prisma.bot.update({ where: { id: first.id }, data: { chatInstructions: 'Keep my menus.' } });
        await share(first.id, sara);
        // Another Brick gets the same content and turns Discover on
        await prisma.bot.update({ where: { id: second.id }, data: { chatInstructions: 'Keep my menus.' } });
        const two = await share(second.id, sara);
        const hashes = await prisma.brickTemplateVersion.findMany({ where: { templateId: { in: [one, two] }, number: 2 }, select: { contentHash: true } });
        expect(hashes.length).toBe(1);
        await setTemplateDiscover(second.id, sara.id, { on: true });
        expect(await listing(tpl(two), 1)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });
      } finally {
        await dropBricks({ where: { id: { in: [first.id, second.id] } } });
      }
    });

    it('a copy made by an older Orbit (no ancestors kept) is repaired when its original goes, and a copy of it records the whole chain', async () => {
      const original = await artifact(sara);
      await setArtifactDiscover(original, viewer(sara), { on: true }, ctx());
      await publishAndList(original, sara, 2);
      await holdListing((await listing(art(original), 2))!.id, 'policy', omar.id, NOW);
      const legacy = await artifact(omar);
      await prisma.artifact.update({ where: { id: legacy }, data: { copiedFromId: original, copyAncestors: [] } });
      // A copy of that copy is made by this Orbit: the chain it records walks the legacy link
      const child = (await copyArtifact(legacy, viewer(omar), null, ctx())).artifact.id;
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id: child } })).copyAncestors).toEqual([original, legacy]);
      // The original is deleted: the legacy copy keeps what it needs to stay held
      await deleteArtifact(original, viewer(sara), ctx(at(1)));
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id: legacy } })).copyAncestors).toEqual([original]);
      await setArtifactDiscover(legacy, viewer(omar), { on: true }, ctx(at(2)));
      await publishArtifact(legacy, viewer(omar), { version: 2 }, ctx(at(3)));
      expect(await listing(art(legacy), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });
    });

    it('rolling deploy: copies made and deleted by an older Orbit (no ancestors kept) still reach a hold on the first page, even when the pages in between are deleted by it', async () => {
      const a = await artifact(sara);
      await setArtifactDiscover(a, viewer(sara), { on: true }, ctx());
      await publishAndList(a, sara, 2);
      // An older Orbit made a copy of a, a copy of that, and a copy of that: only copied_from_id is written
      const b = await artifact(omar);
      const c = await artifact(omar);
      const d = await artifact(omar);
      await prisma.artifact.update({ where: { id: b }, data: { copiedFromId: a, copyAncestors: [] } });
      await prisma.artifact.update({ where: { id: c }, data: { copiedFromId: b, copyAncestors: [] } });
      await prisma.artifact.update({ where: { id: d }, data: { copiedFromId: c, copyAncestors: [] } });
      // ...and deleted the pages in between with a plain delete (nothing of this release runs there): the database keeps what the copies need
      await dropPage({ where: { id: b } });
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id: c } })).copyAncestors).toEqual([a, b]);
      await dropPage({ where: { id: c } });
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id: d } })).copyAncestors).toEqual([a, b, c]);
      // A hold on the first page, after all of that, reaches the last copy
      await holdListing((await listing(art(a), 2))!.id, 'policy', omar.id, NOW);
      await setArtifactDiscover(d, viewer(omar), { on: true }, ctx(at(1)));
      await publishArtifact(d, viewer(omar), { version: 2 }, ctx(at(2)));
      expect(await listing(art(d), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });
      expect(await inNewFor(art(d))).toHaveLength(0);
      // The older Orbit keeps going: a copy of c (which kept [a, b]), a copy of that, and then the middle one is deleted. The list of c is used, so a is not lost
      const g = await artifact(omar);
      const h = await artifact(omar);
      await prisma.artifact.update({ where: { id: g }, data: { copiedFromId: d, copyAncestors: [] } });
      await prisma.artifact.update({ where: { id: h }, data: { copiedFromId: g, copyAncestors: [] } });
      await dropPage({ where: { id: g } });
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id: h } })).copyAncestors).toEqual([a, b, c, d, g]);
      // The sequence CodeRabbit gave: c kept [a, b] (b deleted), d was made from c and e from d by the older Orbit, then d is deleted
      const a2 = await artifact(sara);
      const b2 = await artifact(omar);
      const c2 = await artifact(omar);
      const d2 = await artifact(omar);
      const e2 = await artifact(omar);
      await prisma.artifact.update({ where: { id: b2 }, data: { copiedFromId: a2, copyAncestors: [] } });
      await prisma.artifact.update({ where: { id: c2 }, data: { copiedFromId: b2, copyAncestors: [] } });
      await dropPage({ where: { id: b2 } });
      await prisma.artifact.update({ where: { id: d2 }, data: { copiedFromId: c2, copyAncestors: [] } });
      await prisma.artifact.update({ where: { id: e2 }, data: { copiedFromId: d2, copyAncestors: [] } });
      await dropPage({ where: { id: d2 } });
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id: e2 } })).copyAncestors).toEqual([a2, b2, c2, d2]);
      // A copy made by the older Orbit from a page that kept [a2, b2] (a list of its own) has none: a hold on a2 still reaches it, listed or not
      const holdOnA2 = async () => holdListing((await prisma.discoverListing.findFirstOrThrow({ where: { item: { artifactId: a2 } } })).id, 'policy', omar.id, NOW);
      await setArtifactDiscover(a2, viewer(sara), { on: true }, ctx());
      await publishAndList(a2, sara, 2);
      const f2 = await artifact(omar);
      await prisma.artifact.update({ where: { id: f2 }, data: { copiedFromId: c2, copyAncestors: [] } });
      await setArtifactDiscover(f2, viewer(omar), { on: true }, ctx());
      await publishAndList(f2, omar, 2);
      expect(await inNewFor(art(f2))).toHaveLength(1);
      // The hold row alone (the step that tells copies has not run): the list already leaves it out
      await prisma.discoverHold.create({ data: { kind: 'artifact', key: a2, sourceId: a2, reason: 'policy' } });
      expect(await inNewFor(art(f2))).toHaveLength(0);
      await prisma.discoverHold.deleteMany({ where: { sourceId: a2 } });
      expect(await inNewFor(art(f2))).toHaveLength(1);
      // And the real hold brings it in line, through the copy that has a list
      await holdOnA2();
      expect(await listing(art(f2), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });
      // I29: one statement deletes two copies in a row that both have no list (an older Orbit deleting a person's pages): nothing above them is lost
      const p1 = await artifact(sara);
      const p2 = await artifact(omar);
      const p3 = await artifact(omar);
      const p4 = await artifact(omar);
      await prisma.artifact.update({ where: { id: p2 }, data: { copiedFromId: p1, copyAncestors: [] } });
      await prisma.artifact.update({ where: { id: p3 }, data: { copiedFromId: p2, copyAncestors: [] } });
      await prisma.artifact.update({ where: { id: p4 }, data: { copiedFromId: p3, copyAncestors: [] } });
      await remember();
      await prisma.artifact.deleteMany({ where: { id: { in: [p2, p3] } } });
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id: p4 } })).copyAncestors).toEqual([p1, p2, p3]);
      // A copy that already has its list keeps it
      const e = await artifact(omar);
      const f = await artifact(omar);
      await prisma.artifact.update({ where: { id: e }, data: { copiedFromId: a, copyAncestors: [a] } });
      await prisma.artifact.update({ where: { id: f }, data: { copiedFromId: e, copyAncestors: ['kept'] } });
      await dropPage({ where: { id: e } });
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id: f } })).copyAncestors).toEqual(['kept']);
    });

    it('an inherited hold hides a copy’s own verdict and gives it back on release when the title is the same; a changed title is a new check', async () => {
      for (const renamed of [false, true]) {
        const original = await artifact(sara);
        await setArtifactDiscover(original, viewer(sara), { on: true }, ctx());
        await publishAndList(original, sara, 2);
        const copy = await artifact(omar);
        await prisma.artifact.update({ where: { id: copy }, data: { copiedFromId: original } });
        await setArtifactDiscover(copy, viewer(omar), { on: true }, ctx());
        await publishArtifact(copy, viewer(omar), { version: 2 }, ctx());
        // The copy's own check says: details are missing
        expect(await answer(art(copy), 2, { kind: 'needs_changes', reason: 'details_missing' })).toMatchObject({ accepted: true });
        // Universe holds the original: the copy shows the hold
        await holdListing((await listing(art(original), 2))!.id, 'policy', omar.id, NOW);
        expect(await listing(art(copy), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy', heldReason: 'details_missing' });
        if (renamed) {
          await prisma.artifact.update({ where: { id: copy }, data: { title: 'Quest board, renamed in the hold' } });
          await publishArtifact(copy, viewer(omar), { version: 2 }, ctx(at(1)));
          expect(await listing(art(copy), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy', heldReason: null, shownTitle: 'Quest board, renamed in the hold' });
        }
        expect(await releaseHold((await listing(art(original), 2))!.id, omar.id, at(2))).toBe(true);
        if (renamed) expect(await listing(art(copy), 2)).toMatchObject({ state: 'checking', reasonCode: null });
        else expect(await listing(art(copy), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'details_missing', heldReason: 'details_missing' });
      }
    });

    // The database keeps a plan for a statement inside the trigger after a few runs in one session, and the other tests have run it many times by now:
    // time the big shapes the way a long-lived connection sees them, not a fresh one
    async function warmTrigger(): Promise<void> {
      const base = `warm-${tag}-${Math.random().toString(36).slice(2, 8)}`;
      await prisma.$executeRawUnsafe(
        `INSERT INTO "artifacts" ("id", "maker_bot_id", "maker_name", "title", "kind", "open_scope", "latest_version", "updated_at", "copied_from_id")
         SELECT '${base}-' || g, 'bot-${tag}', 'Maker', 'Bulk', 'page', 'link', 1, now(), CASE WHEN g % 2 = 0 THEN '${base}-' || (g - 1) END FROM generate_series(1, 40) g`,
      );
      for (let n = 1; n <= 12; n += 1) await prisma.$executeRawUnsafe(`DELETE FROM "artifacts" WHERE "id" = '${base}-${2 * n - 1}'`);
      await prisma.$executeRawUnsafe(`DELETE FROM "artifacts" WHERE "id" LIKE '${base}-%'`);
    }

    it('L21: a delete of very many pages with very many copies that have no list stays fast, whatever plan the database picks for the statement’s own rows', async () => {
      // Pages in chains of five (the first has no parent) and one copy of the last page of each chain, all made by an older Orbit (no list). The
      // pages go in ONE statement. Without the temporary indexed table of deleted rows these two shapes take a minute and many minutes.
      await warmTrigger();
      for (const { pages, limit } of [{ pages: 50_000, limit: 10_000 }, { pages: 100_000, limit: 20_000 }]) {
        const copies = pages / 5;
        const base = `big-${tag}-${pages}`;
        await prisma.$executeRawUnsafe(
          `INSERT INTO "artifacts" ("id", "maker_bot_id", "maker_name", "title", "kind", "open_scope", "latest_version", "updated_at", "copied_from_id")
           SELECT '${base}-p-' || g, 'bot-${tag}', 'Maker', 'Bulk', 'page', 'link', 1, now(), CASE WHEN g % 5 = 1 THEN NULL ELSE '${base}-p-' || (g - 1) END FROM generate_series(1, ${pages}) g`,
        );
        await prisma.$executeRawUnsafe(
          `INSERT INTO "artifacts" ("id", "maker_bot_id", "maker_name", "title", "kind", "open_scope", "latest_version", "updated_at", "copied_from_id")
           SELECT '${base}-h-' || g, 'bot-${tag}', 'Maker', 'Bulk', 'page', 'link', 1, now(), '${base}-p-' || (g * 5) FROM generate_series(1, ${copies}) g`,
        );
        const started = Date.now();
        await prisma.$executeRawUnsafe(`DELETE FROM "artifacts" WHERE "id" LIKE '${base}-p-%'`);
        const took = Date.now() - started;
        const repaired = await prisma.$queryRawUnsafe<Array<{ done: bigint; total: bigint }>>(`SELECT count(*) FILTER (WHERE cardinality("copy_ancestors") = 5) AS done, count(*) AS total FROM "artifacts" WHERE "id" LIKE '${base}-h-%'`);
        expect(Number(repaired[0].total)).toBe(copies);
        expect(Number(repaired[0].done)).toBe(copies);
        const sample = await prisma.artifact.findUniqueOrThrow({ where: { id: `${base}-h-3` } });
        expect(sample.copyAncestors).toEqual([11, 12, 13, 14, 15].map((n) => `${base}-p-${n}`));
        expect(took).toBeLessThan(limit);
        await prisma.$executeRawUnsafe(`DELETE FROM "artifacts" WHERE "id" LIKE '${base}-h-%'`);
      }
    }, 300_000);

    it('L24: a delete of more than 100,000 pages that each carry a full list of 101 ancestors, each with a copy that has none, neither fails nor takes gigabytes', async () => {
      // The earlier shape held every deleted row with its whole list in one jsonb value: it failed at about 94,000 such rows ("total size of jsonb
      // object elements exceeds the maximum of 268435455 bytes") and used about 570 MB at 50,000. Now only the lists the copies of one round need
      // are read, 2,000 at a time. 2,500 copies are enough to cross a round; every copy with a full list also costs an index update, so more of
      // them only make the test slower.
      await warmTrigger();
      const pages = 110_000;
      const copies = 2_500;
      const base = `big-${tag}-full`;
      await prisma.$executeRawUnsafe(
        `INSERT INTO "artifacts" ("id", "maker_bot_id", "maker_name", "title", "kind", "open_scope", "latest_version", "updated_at", "copied_from_id", "copy_ancestors")
         SELECT '${base}-p-' || g, 'bot-${tag}', 'Maker', 'Bulk', 'page', 'link', 1, now(), '${base}-p-' || (g - 1),
                ARRAY(SELECT '${base}-anc-' || lpad(n::text, 14, '0') FROM generate_series(1, 101) n)
         FROM generate_series(1, ${pages}) g`,
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO "artifacts" ("id", "maker_bot_id", "maker_name", "title", "kind", "open_scope", "latest_version", "updated_at", "copied_from_id")
         SELECT '${base}-h-' || g, 'bot-${tag}', 'Maker', 'Bulk', 'page', 'link', 1, now(), '${base}-p-' || g FROM generate_series(1, ${copies}) g`,
      );
      const started = Date.now();
      await prisma.$executeRawUnsafe(`DELETE FROM "artifacts" WHERE "id" LIKE '${base}-p-%'`);
      const took = Date.now() - started;
      const repaired = await prisma.$queryRawUnsafe<Array<{ done: bigint; total: bigint }>>(
        `SELECT count(*) FILTER (WHERE cardinality("copy_ancestors") = 101) AS done, count(*) AS total FROM "artifacts" WHERE "id" LIKE '${base}-h-%'`,
      );
      expect(Number(repaired[0].total)).toBe(copies);
      expect(Number(repaired[0].done)).toBe(copies);
      for (const n of [77, 2_001, 2_500]) {
        const sample = await prisma.artifact.findUniqueOrThrow({ where: { id: `${base}-h-${n}` } });
        expect(sample.copyAncestors[100]).toBe(`${base}-p-${n}`);
        expect(sample.copyAncestors[0]).toBe(`${base}-anc-${'2'.padStart(14, '0')}`);
      }
      expect(took).toBeLessThan(60_000);
      await prisma.$executeRawUnsafe(`DELETE FROM "artifacts" WHERE "id" LIKE '${base}-h-%'`);
    }, 300_000);

    it('L22: thousands of deletes that each repair a copy in ONE transaction neither fail nor pile up locks, and say nothing', async () => {
      const base = `lock-${tag}`;
      await prisma.$executeRawUnsafe(
        `INSERT INTO "artifacts" ("id", "maker_bot_id", "maker_name", "title", "kind", "open_scope", "latest_version", "updated_at", "copied_from_id")
         SELECT '${base}-' || g, 'bot-${tag}', 'Maker', 'Bulk', 'page', 'link', 1, now(), CASE WHEN g % 2 = 0 THEN '${base}-' || (g - 1) ELSE NULL END FROM generate_series(1, 6000) g`,
      );
      const locks = await prisma.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`DO $$ DECLARE i int; BEGIN FOR i IN 1..3000 LOOP DELETE FROM "artifacts" WHERE "id" = '${base}-' || (2 * i - 1); END LOOP; END $$`);
          return (await tx.$queryRawUnsafe<Array<{ n: bigint }>>('SELECT count(*) AS n FROM pg_locks WHERE pid = pg_backend_pid()'))[0].n;
        },
        { timeout: 60_000 },
      );
      expect(Number(locks)).toBeLessThan(200);
      expect(Number((await prisma.$queryRawUnsafe<Array<{ n: bigint }>>(`SELECT count(*) AS n FROM "artifacts" WHERE "id" LIKE '${base}-%' AND cardinality("copy_ancestors") = 1`))[0].n)).toBe(3000);
      await prisma.$executeRawUnsafe(`DELETE FROM "artifacts" WHERE "id" LIKE '${base}-%'`);
    }, 120_000);

    it('a title changed by something that skipped the step is never listed, never asked for, and is brought in line by the status and by the sweep', async () => {
      for (const way of ['status', 'sweep'] as const) {
        const id = await artifact(sara);
        await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
        await publishAndList(id, sara, 2);
        expect(await inNewFor(art(id))).toHaveLength(1);
        // Republished after a rename by an older Orbit: the listing was not told
        await prisma.artifact.update({ where: { id }, data: { publishedTitle: `Renamed by an older Orbit ${way}` } });
        expect(await stateOf(art(id), 2)).toBe('on_discover');
        expect(await inNewFor(art(id))).toHaveLength(0);
        if (way === 'status') expect(await discoverStatus(art(id), at(1))).toMatchObject({ state: 'checking', version: 2 });
        else {
          expect(await reconcileMissing(500, at(1))).toBeGreaterThanOrEqual(1);
          expect(await listing(art(id), 2)).toMatchObject({ state: 'checking' });
        }
        expect(await listing(art(id), 2)).toMatchObject({ shownTitle: `Renamed by an older Orbit ${way}` });
      }
    });

    it('the status shows the hold that reaches a page, not only its own: held now, and checking again once the hold is gone', async () => {
      const original = await artifact(sara);
      await setArtifactDiscover(original, viewer(sara), { on: true }, ctx());
      await publishAndList(original, sara, 2);
      const copy = await artifact(omar);
      await prisma.artifact.update({ where: { id: copy }, data: { copiedFromId: original } });
      await setArtifactDiscover(copy, viewer(omar), { on: true }, ctx());
      await publishAndList(copy, omar, 2);
      expect(await discoverStatus(art(copy), NOW)).toMatchObject({ state: 'on_discover' });
      // A hold the copy has not been told about (the step that tells it failed)
      await prisma.discoverHold.create({ data: { kind: 'artifact', key: original, sourceId: original, reason: 'policy' } });
      try {
        expect(await discoverStatus(art(copy), NOW)).toMatchObject({ state: 'needs_changes', reason: { code: 'policy' } });
      } finally {
        await prisma.discoverHold.deleteMany({ where: { sourceId: original } });
      }
      expect(await discoverStatus(art(copy), at(1))).toMatchObject({ state: 'checking' });
    });

    it('a version that is no longer a candidate never takes a place in the queue, whatever limit is asked', async () => {
      const gone = await artifact(sara);
      await setArtifactDiscover(gone, viewer(sara), { on: true }, ctx());
      await publishArtifact(gone, viewer(sara), { version: 2 }, ctx());
      const kept = await artifact(sara);
      await setArtifactDiscover(kept, viewer(sara), { on: true }, ctx(at(1)));
      await publishArtifact(kept, viewer(sara), { version: 2 }, ctx(at(1)));
      // An older Orbit unpublishes the first while its check waits
      await prisma.artifact.update({ where: { id: gone }, data: { publishedVersion: null } });
      const queue = await listChecking(1000, at(60));
      expect(queue.some((one) => one.subjectId === gone)).toBe(false);
      expect(queue.some((one) => one.subjectId === kept)).toBe(true);
      expect((await listChecking(queue.length, at(60))).some((one) => one.subjectId === kept)).toBe(true);
    });

    it('releasing a hold left by a deleted original frees every copy of it, not only the one it was asked from', async () => {
      const original = await artifact(sara);
      await setArtifactDiscover(original, viewer(sara), { on: true }, ctx());
      await publishAndList(original, sara, 2);
      await holdListing((await listing(art(original), 2))!.id, 'policy', omar.id, NOW);
      const copies: string[] = [];
      for (let n = 0; n < 2; n++) {
        const copy = await artifact(omar);
        await prisma.artifact.update({ where: { id: copy }, data: { copiedFromId: original } });
        await setArtifactDiscover(copy, viewer(omar), { on: true }, ctx(at(1)));
        await publishArtifact(copy, viewer(omar), { version: 2 }, ctx(at(1)));
        expect(await stateOf(art(copy), 2)).toBe('needs_changes');
        copies.push(copy);
      }
      await deleteArtifact(original, viewer(sara), ctx(at(2)));
      expect(await releaseHold((await listing(art(copies[0]), 2))!.id, omar.id, at(3))).toBe(true);
      expect(await stateOf(art(copies[0]), 2)).toBe('checking');
      expect(await stateOf(art(copies[1]), 2)).toBe('checking');
    });
  });

  describe('what CodeRabbit found on the release PR (#1104)', () => {
    const copyOf = async (owner: Person, from: string | null, ancestors: string[] = []) => {
      const id = await artifact(owner);
      await prisma.artifact.update({ where: { id }, data: { copiedFromId: from, copyAncestors: ancestors } });
      return id;
    };
    /** The files of this suite, with one thing to do the first time a file is read (a copy reads the file after it has read the page). */
    const filesThat = (first: () => Promise<void>): ArtifactFiles => {
      let done = false;
      return {
        ...files,
        async get(key) {
          if (!done) {
            done = true;
            await first();
          }
          return files.get(key);
        },
      };
    };

    it('a copy records the ancestry as it is when it is saved: a page above that is deleted meanwhile (and repairs the one under it) leaves no gap', async () => {
      const root = await artifact(sara);
      const middle = await copyOf(omar, root, [root]);
      // Made by an older Orbit: no list
      const bare = await copyOf(omar, middle);
      const copy = await copyArtifact(bare, viewer(omar), null, { files: filesThat(async () => void (await dropPage({ where: { id: middle } }))), now: NOW });
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id: copy.artifact.id } })).copyAncestors).toEqual([root, middle, bare]);
    });

    it('a copy of a page that is gone by the time it is saved is not made, so no chain with a missing end is kept', async () => {
      const root = await artifact(sara);
      const bare = await copyOf(omar, root);
      await expect(copyArtifact(bare, viewer(omar), null, { files: filesThat(async () => void (await dropPage({ where: { id: bare } }))), now: NOW })).rejects.toMatchObject({ code: 'not_found', status: 404 });
      expect(await prisma.artifact.count({ where: { copiedFromId: bare } })).toBe(0);
    });

    it('sharing a template again while Universe holds it holds the templates that already have the new content, at once', async () => {
      const make = (instructions: string) => createBrick({ ownerId: sara.id, name: 'Held Twin', description: 'Keeps recipes', characterTextureId: 'brick-red', chatInstructions: instructions, hello: 'Hi' });
      const held = await make('Keep my recipes.');
      const other = await make('Keep my other recipes.');
      try {
        const heldTemplate = await share(held.id, sara);
        await setTemplateDiscover(held.id, sara.id, { on: true });
        expect(await answer(tpl(heldTemplate), 1)).toMatchObject({ accepted: true });
        await holdListing((await listing(tpl(heldTemplate), 1))!.id, 'policy', omar.id, NOW);
        const otherTemplate = await share(other.id, sara);
        await setTemplateDiscover(other.id, sara.id, { on: true });
        expect(await answer(tpl(otherTemplate), 1)).toMatchObject({ accepted: true, state: 'on_discover' });
        // The held template is changed to be the same as the other one and shared again
        await prisma.bot.update({ where: { id: held.id }, data: { chatInstructions: 'Keep my other recipes.' } });
        await share(held.id, sara);
        expect(await listing(tpl(otherTemplate), 1)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });
        // So letting the hold go brings it back as a new question, never straight to listed
        expect(await releaseHold((await listing(tpl(heldTemplate), 2))!.id, omar.id, at(1))).toBe(true);
        expect(await stateOf(tpl(otherTemplate), 1)).toBe('checking');
      } finally {
        await dropBricks({ where: { id: { in: [held.id, other.id] } } });
      }
    });

    it('"we could not finish checking" does not promise another check (nothing asks again), in both languages', async () => {
      const { REASON_TEXT } = await import('@/lib/discover-reasons');
      expect(REASON_TEXT.check_unavailable.en).not.toMatch(/again|will be/i);
      expect(REASON_TEXT.check_unavailable.ar).not.toContain('مرة أخرى');
      expect(REASON_TEXT.check_unavailable.ar).not.toContain('سيُفحص');
    });

    it('a hold or a release that reaches more copies than one pass walks through is finished by the sweep, in both directions', async () => {
      const { reach } = await import('@/lib/discover');
      const original = await artifact(sara);
      await setArtifactDiscover(original, viewer(sara), { on: true }, ctx());
      await publishAndList(original, sara, 2);
      const copies: string[] = [];
      for (let n = 0; n < 3; n++) {
        const copy = await copyOf(omar, original);
        await setArtifactDiscover(copy, viewer(omar), { on: true }, ctx());
        await publishArtifact(copy, viewer(omar), { version: 2 }, ctx());
        expect(await answer(art(copy), 2)).toMatchObject({ accepted: true, state: 'on_discover' });
        copies.push(copy);
      }
      const states = async () => Promise.all(copies.map((copy) => stateOf(art(copy), 2)));
      const before = reach.max;
      reach.max = 2;
      try {
        await holdListing((await listing(art(original), 2))!.id, 'policy', omar.id, at(1));
        // One copy was not reached by the pass that held the original (it is never listed meanwhile); the sweep holds it
        expect((await states()).filter((one) => one === 'needs_changes')).toHaveLength(2);
        expect(await reconcileMissing(500, at(2))).toBeGreaterThanOrEqual(1);
        expect(await states()).toEqual(['needs_changes', 'needs_changes', 'needs_changes']);
        expect(await releaseHold((await listing(art(original), 2))!.id, omar.id, at(3))).toBe(true);
        expect((await states()).filter((one) => one === 'checking')).toHaveLength(2);
        expect(await reconcileMissing(500, at(4))).toBeGreaterThanOrEqual(1);
        expect(await states()).toEqual(['checking', 'checking', 'checking']);
      } finally {
        reach.max = before;
      }
    });

    it('a copy that already needs changes for its own reason shows the reason of the hold that reaches it', async () => {
      const original = await artifact(sara);
      await setArtifactDiscover(original, viewer(sara), { on: true }, ctx());
      await publishAndList(original, sara, 2);
      const copy = await copyOf(omar, original);
      await setArtifactDiscover(copy, viewer(omar), { on: true }, ctx());
      await publishArtifact(copy, viewer(omar), { version: 2 }, ctx());
      expect(await answer(art(copy), 2, { kind: 'needs_changes', reason: 'details_missing' })).toMatchObject({ accepted: true });
      // The hold is there but nobody has brought the copy in line yet
      await prisma.discoverHold.create({ data: { kind: 'artifact', key: original, sourceId: original, reason: 'policy' } });
      const status = await discoverStatus(art(copy), at(1));
      expect(status).toMatchObject({ state: 'needs_changes', reason: { code: 'policy' } });
      expect(await listing(art(copy), 2)).toMatchObject({ reasonCode: 'policy', heldReason: 'details_missing' });
    });

    it('the status pairs a version with the listing of that same moment, even when a publish lands while it is being read', async () => {
      const id = await artifact(sara, { versions: 3 });
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      await publishArtifact(id, viewer(sara), { version: 3 }, ctx(at(1)));
      expect(await stateOf(art(id), 2)).toBe('off');
      // Version 2 is published again after the status has read the item and its listings, and before it reads what is published: the status
      // reads in one snapshot, so the second read still sees what the first saw (a single read of each, in separate statements, would see the publish)
      const real = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
      let fired = false;
      const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, options?: unknown) => {
        // The first step the status starts is its read
        if (fired || typeof fn !== 'function') return real(fn, options);
        return real(
          (tx: { artifact: { findUnique: (...args: unknown[]) => Promise<unknown> } }) =>
            (fn as (client: unknown) => Promise<unknown>)(
              new Proxy(tx, {
                get(target, key, receiver) {
                  if (key !== 'artifact') return Reflect.get(target, key, receiver);
                  return new Proxy(target.artifact, {
                    get(model, name) {
                      if (name !== 'findUnique') return Reflect.get(model, name);
                      return async (...args: unknown[]) => {
                        if (!fired) {
                          fired = true;
                          await publishArtifact(id, viewer(sara), { version: 2 }, ctx(at(2)));
                        }
                        return model.findUnique(...args);
                      };
                    },
                  });
                },
              }),
            ),
          options,
        );
      }) as never);
      try {
        const status = await discoverStatus(art(id), at(3));
        expect(fired).toBe(true);
        // Never version 2 with the old "off" listing it had before this very publish queued its check
        expect(status).not.toMatchObject({ version: 2, state: 'off' });
        expect(status).toMatchObject({ version: 3, state: 'checking' });
      } finally {
        spy.mockRestore();
      }
    });

    it('a version an older Orbit unpublished is swept off, so publishing the same version and title again is a new check, not the old approval', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishAndList(id, sara, 2);
      // Cleared by something that does not know about Discover
      await prisma.artifact.update({ where: { id }, data: { publishedVersion: null, publishedTitle: null } });
      expect(await reconcileMissing(500, at(1))).toBeGreaterThanOrEqual(1);
      expect(await listing(art(id), 2)).toMatchObject({ state: 'off', reasonCode: 'unpublished' });
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx(at(2)));
      expect(await listing(art(id), 2)).toMatchObject({ state: 'checking' });
      expect(await inNewFor(art(id))).toHaveLength(0);
    });

    it('a passing check whose suggested shelf was retired meanwhile lists the version in New; a shelf that is not there, or does not fit, is still refused', async () => {
      const gone = await newShelf('Retired meanwhile');
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      await retireShelf(gone.id, null, NOW);
      expect(await answer(art(id), 2, passes(gone.id))).toMatchObject({ accepted: true, state: 'on_discover' });
      expect((await prisma.discoverItem.findUniqueOrThrow({ where: { artifactId: id } })).shelfAutoId).toBeNull();
      expect(await inNewFor(art(id))).toHaveLength(1);
      const other = await artifact(sara);
      await setArtifactDiscover(other, viewer(sara), { on: true }, ctx());
      await publishArtifact(other, viewer(sara), { version: 2 }, ctx());
      await expect(answer(art(other), 2, passes(randomUUID()))).rejects.toMatchObject({ status: 404 });
      expect(await stateOf(art(other), 2)).toBe('checking');
    });

    it('a release that fails half way is finished by the sweep: the copies the hold reached are not left held', async () => {
      const original = await artifact(sara);
      await setArtifactDiscover(original, viewer(sara), { on: true }, ctx());
      await publishAndList(original, sara, 2);
      await holdListing((await listing(art(original), 2))!.id, 'policy', omar.id, NOW);
      const copies: string[] = [];
      for (let n = 0; n < 2; n++) {
        const copy = await copyOf(omar, original);
        await setArtifactDiscover(copy, viewer(omar), { on: true }, ctx(at(1)));
        await publishArtifact(copy, viewer(omar), { version: 2 }, ctx(at(1)));
        expect(await stateOf(art(copy), 2)).toBe('needs_changes');
        copies.push(copy);
      }
      await deleteArtifact(original, viewer(sara), ctx(at(2)));
      // The release itself (it frees the copy it was asked from), then the list of what it reached, then one step for each copy (in no fixed order): they all fail
      let calls = 0;
      const real = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
      const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((...args: unknown[]) => {
        calls += 1;
        if (calls >= 3) return Promise.reject(new Error('the database went away'));
        return real(...args);
      }) as never);
      try {
        await expect(releaseHold((await listing(art(copies[0]), 2))!.id, omar.id, at(3))).rejects.toThrow('the database went away');
      } finally {
        spy.mockRestore();
      }
      // The hold row is gone and cannot be found again from the copy, but the other copy is still in "needs changes" with no hold on it
      expect(await prisma.discoverHold.count({ where: { key: original, releasedAt: null } })).toBe(0);
      expect((await Promise.all(copies.map((copy) => stateOf(art(copy), 2)))).filter((one) => one === 'needs_changes')).toHaveLength(1);
      expect(await reconcileMissing(500, at(4))).toBeGreaterThanOrEqual(1);
      expect(await Promise.all(copies.map((copy) => stateOf(art(copy), 2)))).toEqual(['checking', 'checking']);
    });

    it('releasing what a deleted original left behind frees every copy of it, also the ones whose own row was left under another copy of it', async () => {
      const root = await artifact(sara);
      await setArtifactDiscover(root, viewer(sara), { on: true }, ctx());
      await publishAndList(root, sara, 2);
      await holdListing((await listing(art(root), 2))!.id, 'policy', omar.id, NOW);
      // Two copies of it, each with a copy of its own; all listed (so held)
      const make = async (from: string) => {
        const id = await copyOf(omar, from);
        await setArtifactDiscover(id, viewer(omar), { on: true }, ctx(at(1)));
        await publishArtifact(id, viewer(omar), { version: 2 }, ctx(at(1)));
        expect(await stateOf(art(id), 2)).toBe('needs_changes');
        return id;
      };
      const m = await make(root);
      const n = await make(root);
      const m2 = await make(m);
      const n2 = await make(n);
      // The two middle copies go, then the original: each leaves rows behind under the original's id
      await deleteArtifact(m, viewer(omar), ctx(at(2)));
      await deleteArtifact(n, viewer(omar), ctx(at(2)));
      await deleteArtifact(root, viewer(sara), ctx(at(2)));
      expect(await releaseHold((await listing(art(m2), 2))!.id, omar.id, at(3))).toBe(true);
      expect(await stateOf(art(m2), 2)).toBe('checking');
      expect(await stateOf(art(n2), 2)).toBe('checking');
      expect(await prisma.discoverHold.count({ where: { sourceId: root, releasedAt: null } })).toBe(0);
    });

    it('the migration gives up on a lock after 5 seconds for the statements that lock tables in use, and only for them', () => {
      const sql = readFileSync(join(process.cwd(), 'prisma/migrations/20261211100000_discover_listing_core/migration.sql'), 'utf8');
      const set = "SET lock_timeout = '5s';";
      const first = sql.indexOf(set);
      expect(first).toBeGreaterThanOrEqual(0);
      // Set before anything takes a lock on a table in use, and cleared before the backfill
      expect(first).toBeLessThan(sql.indexOf('CREATE TABLE "discover_items"'));
      expect(first).toBeLessThan(sql.indexOf('CREATE INDEX IF NOT EXISTS "artifacts_copied_from_id_idx"'));
      expect(first).toBeLessThan(sql.indexOf('ADD COLUMN IF NOT EXISTS "copy_ancestors"'));
      const reset = sql.indexOf('RESET lock_timeout;');
      expect(reset).toBeGreaterThan(sql.indexOf('ADD COLUMN IF NOT EXISTS "copy_ancestors"'));
      expect(reset).toBeLessThan(sql.indexOf('-- backfill:start'));
      // And again for the index and the triggers that follow it, cleared at the end: after the last foreign key, which locks the tables it points at
      const second = sql.indexOf(set, reset);
      expect(second).toBeGreaterThan(sql.indexOf('-- backfill:end'));
      expect(second).toBeLessThan(sql.indexOf('CREATE INDEX IF NOT EXISTS "artifacts_copy_ancestors_idx"'));
      expect(second).toBeLessThan(sql.indexOf('CREATE TRIGGER "artifacts_keep_copy_ancestors_trigger"'));
      expect(sql.lastIndexOf('RESET lock_timeout;')).toBeGreaterThan(sql.lastIndexOf('ADD CONSTRAINT'));
      // Statement by statement, in order: the limit is on at every one that creates or alters something outside the backfill
      expect(statementsWithoutTimeout(sql)).toEqual([]);
    });

    it('the trigger that refuses a copy of a page that is gone is in a migration of its own, newer than the Discover one, with the lock limit on', async () => {
      const sql = readFileSync(join(process.cwd(), 'prisma/migrations/20261215180000_artifacts_copy_needs_source/migration.sql'), 'utf8');
      expect(statementsWithoutTimeout(sql)).toEqual([]);
      expect(sql.indexOf("SET lock_timeout = '5s';")).toBeLessThan(sql.indexOf('CREATE TRIGGER'));
      expect(sql.lastIndexOf('RESET lock_timeout;')).toBeGreaterThan(sql.indexOf('CREATE TRIGGER'));
      // The Discover migration (already deployed to the development database) does not carry it
      expect(readFileSync(join(process.cwd(), 'prisma/migrations/20261211100000_discover_listing_core/migration.sql'), 'utf8')).not.toContain('artifacts_copy_needs_source');
      // And it is there after a deploy
      const rows = await prisma.$queryRaw<Array<{ tgname: string }>>`SELECT tgname FROM pg_trigger WHERE tgrelid = 'artifacts'::regclass AND NOT tgisinternal AND tgname = 'artifacts_copy_needs_source_trigger'`;
      expect(rows).toHaveLength(1);
    });

    it('the check of the lock limit sees a RESET placed before a foreign key, even with the final RESET still at the end', () => {
      const sql = readFileSync(join(process.cwd(), 'prisma/migrations/20261211100000_discover_listing_core/migration.sql'), 'utf8');
      const firstKey = sql.indexOf('ALTER TABLE "discover_items" ADD CONSTRAINT');
      const early = `${sql.slice(0, firstKey)}RESET lock_timeout;\n${sql.slice(firstKey)}`;
      const found = statementsWithoutTimeout(early);
      expect(found.length).toBeGreaterThan(0);
      expect(found.every((one) => one.includes('ADD CONSTRAINT'))).toBe(true);
    });
  });

  describe('what CodeRabbit found on the release PR (#1104), third pass', () => {
    const copyOf = async (owner: Person, from: string, ancestors: string[]) => {
      const id = await artifact(owner);
      await prisma.artifact.update({ where: { id }, data: { copiedFromId: from, copyAncestors: ancestors } });
      return id;
    };
    const legacyCopy = (owner: Person, from: string, tx: Pick<typeof prisma, 'artifact'> = prisma) =>
      // What an older Orbit writes: the page it was copied from, and no list of ancestors
      tx.artifact.create({ data: { ownerId: owner.id, makerBotId: `bot-${tag}`, makerName: 'Maker', title: 'Legacy copy', kind: 'page', openScope: 'link', latestVersion: 1, copiedFromId: from } });
    /** Runs `run`, and right after the share's own step has committed (the one that held something), before anything reaches the templates, does `afterShare`. */
    const withTemplatesHeldUntilAfterShare = async <T>(run: () => Promise<T>, afterShare: () => Promise<void>): Promise<T> => {
      const real = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
      const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((...args: unknown[]) => {
        const result = real(...args);
        // The share's own step is the one whose answer says what was held
        return result.then(async (value) => {
          if (value && typeof value === 'object' && 'held' in value && (value as { held: unknown }).held) {
            spy.mockImplementation(real as never);
            await afterShare();
          }
          return value;
        });
      }) as never);
      try {
        return await run();
      } finally {
        spy.mockRestore();
      }
    };

    it('a copy an older Orbit makes from a page that is gone is refused, and one made while that page is being deleted is found by the delete', async () => {
      const root = await artifact(sara);
      await setArtifactDiscover(root, viewer(sara), { on: true }, ctx());
      await publishAndList(root, sara, 2);
      await holdListing((await listing(art(root), 2))!.id, 'policy', omar.id, NOW);
      // The page it would copy is already gone
      await expect(legacyCopy(omar, randomUUID())).rejects.toMatchObject({ code: 'P2003' }); // a foreign key violation, as the database reports it
      // The page is deleted while an older Orbit saves a copy of it: the delete waits for the copy, then finds it and gives it the whole chain
      const middle = await copyOf(omar, root, [root]);
      let late = '';
      let deleting: Promise<unknown> = Promise.resolve();
      await prisma.$transaction(async (tx) => {
        late = (await legacyCopy(omar, middle, tx)).id;
        deleting = dropPage({ where: { id: middle } });
        const outcome = await Promise.race([deleting.then(() => 'deleted'), new Promise((resolve) => setTimeout(() => resolve('waiting'), 500))]);
        expect(outcome).toBe('waiting');
      });
      await deleting;
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id: late } })).copyAncestors).toEqual([root, middle]);
      // So the hold on the first page still reaches it: it is held the moment it is published and listed on
      await setArtifactDiscover(late, viewer(omar), { on: true }, ctx(at(1)));
      bucket.set(`${late}/v1.html`, '<p>v1</p>');
      await prisma.artifactVersion.create({ data: { artifactId: late, number: 1, fileKey: `${late}/v1.html`, sizeBytes: 10 } });
      await publishArtifact(late, viewer(omar), { version: 1 }, ctx(at(1)));
      expect(await listing(art(late), 1)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });
    });

    it('a copy in the middle of a chain that has no item of its own passes the hold on when it is deleted, so a copy that names it and nothing else (no list of ancestors) is still held', async () => {
      const root = await artifact(sara);
      await setArtifactDiscover(root, viewer(sara), { on: true }, ctx());
      await publishAndList(root, sara, 2);
      const rootListing = (await listing(art(root), 2))!;
      expect(await holdListing(rootListing.id, 'policy', omar.id, NOW)).toBe(true);
      // The middle copy was never turned on for Discover: it has no item
      const middle = await copyOf(omar, root, [root]);
      expect(await prisma.discoverItem.count({ where: { artifactId: middle } })).toBe(0);
      await deleteArtifact(middle, viewer(omar), ctx(at(1)));
      // The hold on the root is passed on under the middle copy's id
      expect(await prisma.discoverHold.count({ where: { kind: 'artifact', key: middle, sourceId: root, releasedAt: null } })).toBe(1);
      // A copy that an older Orbit wrote with the middle copy's id and no list: held through that row, though the root is two steps away and the middle copy is gone
      const late = await artifact(omar);
      await prisma.artifact.update({ where: { id: late }, data: { copiedFromId: middle, copyAncestors: [] } });
      await setArtifactDiscover(late, viewer(omar), { on: true }, ctx(at(2)));
      await publishArtifact(late, viewer(omar), { version: 2 }, ctx(at(2)));
      expect(await listing(art(late), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });
      // Releasing the root frees it again, as for any copy
      expect(await releaseHold(rootListing.id, omar.id, at(3))).toBe(true);
      // Leave nothing for the sweep of the tests after this one: the freed copy would be waiting for its check
      await remember();
      await deleteArtifact(late, viewer(omar), ctx(at(4)));
      await deleteArtifact(root, viewer(sara), ctx(at(4)));
      await prisma.discoverHold.deleteMany({ where: { OR: [{ sourceId: root }, { key: middle }] } });
    });

    it('a template whose content was held and then released before the content was reached is asked about again, never listed on its old approval', async () => {
      const make = (instructions: string) => createBrick({ ownerId: sara.id, name: 'Quick Release Twin', description: 'Keeps recipes', characterTextureId: 'brick-red', chatInstructions: instructions, hello: 'Hi' });
      const held = await make('Keep my recipes.');
      const other = await make('Keep my other recipes.');
      try {
        const heldTemplate = await share(held.id, sara);
        await setTemplateDiscover(held.id, sara.id, { on: true });
        expect(await answer(tpl(heldTemplate), 1)).toMatchObject({ accepted: true });
        await holdListing((await listing(tpl(heldTemplate), 1))!.id, 'policy', omar.id, NOW);
        const otherTemplate = await share(other.id, sara);
        await setTemplateDiscover(other.id, sara.id, { on: true });
        expect(await answer(tpl(otherTemplate), 1)).toMatchObject({ accepted: true, state: 'on_discover' });
        await prisma.bot.update({ where: { id: held.id }, data: { chatInstructions: 'Keep my other recipes.' } });
        // Universe releases the hold in the moment between the share and the step that reaches the templates with the new content
        await withTemplatesHeldUntilAfterShare(
          () => share(held.id, sara),
          async () => {
            // (later than the approval: a template's checks are asked in real time, so the time is a minute from now)
            expect(await releaseHold((await listing(tpl(heldTemplate), 2))!.id, omar.id, later(1))).toBe(true);
          },
        );
        // Not listed on the approval it had before its content was held: the release itself asked it again (the row that held its content
        // outlives the release and says when it was released)
        expect(await stateOf(tpl(otherTemplate), 1)).toBe('checking');
        expect(await inNewFor(tpl(otherTemplate))).toHaveLength(0);
      } finally {
        await dropBricks({ where: { id: { in: [held.id, other.id] } } });
      }
    });

    it('a ban from everywhere hides an item and clears nothing: the sweep, the status and every other step leave the approval as it was', async () => {
      const id = await artifact(omar);
      await setArtifactDiscover(id, viewer(omar), { on: true }, ctx());
      await publishAndList(id, omar, 2);
      const before = (await listing(art(id), 2))!;
      const ban = await prisma.ban.create({ data: { userId: omar.id, worldId: null, universeId: null, isActive: true, reason: 'test' } });
      try {
        // The sweep finds nothing to do for a banned maker whose listing is as it should be (a ban is not a reason to touch it)
        expect(await reconcileMissing(500, at(1))).toBe(0);
        expect((await discoverStatus(art(id), at(1)))).toMatchObject({ state: 'not_listed', version: 2, reason: { code: 'unavailable' } });
        // A step that has nothing to do with the ban (the same version published again) runs the same reconcile
        await publishArtifact(id, viewer(omar), { version: 2 }, ctx(at(1)));
        expect(await inNewFor(art(id))).toHaveLength(0);
        expect(await listing(art(id), 2)).toMatchObject({ state: 'on_discover', epoch: before.epoch, listedAt: before.listedAt });
      } finally {
        await prisma.ban.delete({ where: { id: ban.id } });
      }
      // The ban ended: it is listed as it was, with no new check
      expect(await inNewFor(art(id))).toHaveLength(1);
      expect(await listing(art(id), 2)).toMatchObject({ state: 'on_discover', epoch: before.epoch });
      expect((await discoverStatus(art(id), at(2))).state).toBe('on_discover');
      // A page an older Orbit unpublished is still swept off, ban or not
      await prisma.artifact.update({ where: { id }, data: { publishedVersion: null, publishedTitle: null } });
      expect(await reconcileMissing(500, at(3))).toBeGreaterThanOrEqual(1);
      expect(await listing(art(id), 2)).toMatchObject({ state: 'off', reasonCode: 'unpublished' });
    });

    it('a Brick template of a banned maker is left as it was too, by the sweep', async () => {
      const brick = await createBrick({ ownerId: sara.id, name: 'Banned Maker', description: 'Keeps recipes', characterTextureId: 'brick-red', chatInstructions: 'Keep my banned recipes.', hello: 'Hi' });
      try {
        const template = await share(brick.id, sara);
        await setTemplateDiscover(brick.id, sara.id, { on: true });
        expect(await answer(tpl(template), 1)).toMatchObject({ accepted: true, state: 'on_discover' });
        const ban = await prisma.ban.create({ data: { userId: sara.id, worldId: null, universeId: null, isActive: true, reason: 'test' } });
        try {
          expect(await reconcileMissing(500, at(1))).toBe(0);
          expect(await inNewFor(tpl(template))).toHaveLength(0);
          expect(await stateOf(tpl(template), 1)).toBe('on_discover');
        } finally {
          await prisma.ban.delete({ where: { id: ban.id } });
        }
        expect(await inNewFor(tpl(template))).toHaveLength(1);
      } finally {
        await dropBricks({ where: { id: brick.id } });
      }
    });

    it('a copy a failed release left held is finished by the sweep Orbit runs by itself, and the timer is started once and by the server', async () => {
      const original = await artifact(sara);
      await setArtifactDiscover(original, viewer(sara), { on: true }, ctx());
      await publishAndList(original, sara, 2);
      await holdListing((await listing(art(original), 2))!.id, 'policy', omar.id, NOW);
      const copies: string[] = [];
      for (let n = 0; n < 2; n++) {
        const copy = await copyOf(omar, original, [original]);
        await setArtifactDiscover(copy, viewer(omar), { on: true }, ctx(at(1)));
        await publishArtifact(copy, viewer(omar), { version: 2 }, ctx(at(1)));
        expect(await stateOf(art(copy), 2)).toBe('needs_changes');
        copies.push(copy);
      }
      await deleteArtifact(original, viewer(sara), ctx(at(2)));
      // Every step after the release itself fails, so the other copy is left held and a second try finds nothing to do
      let calls = 0;
      const real = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
      const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((...args: unknown[]) => {
        calls += 1;
        if (calls >= 3) return Promise.reject(new Error('the database went away'));
        return real(...args);
      }) as never);
      try {
        await expect(releaseHold((await listing(art(copies[0]), 2))!.id, omar.id, at(3))).rejects.toThrow('the database went away');
      } finally {
        spy.mockRestore();
      }
      expect(await releaseHold((await listing(art(copies[0]), 2))!.id, omar.id, at(4))).toBe(false);
      expect((await Promise.all(copies.map((copy) => stateOf(art(copy), 2)))).filter((one) => one === 'needs_changes')).toHaveLength(1);
      // The sweep that Orbit runs on its own (one run of it here) leaves nothing held
      expect(await runDiscoverSweep()).toBeGreaterThanOrEqual(1);
      expect(await Promise.all(copies.map((copy) => stateOf(art(copy), 2)))).toEqual(['checking', 'checking']);
      // The timer runs it at its interval, once only, and the server starts it
      jest.useFakeTimers();
      try {
        const run = jest.fn(async () => 0);
        stopDiscoverSweep();
        startDiscoverSweep(run, 1000);
        startDiscoverSweep(run, 1000);
        await jest.advanceTimersByTimeAsync(3500);
        expect(run).toHaveBeenCalledTimes(3);
      } finally {
        stopDiscoverSweep();
        jest.useRealTimers();
      }
      expect(readFileSync(join(process.cwd(), 'instrumentation.ts'), 'utf8')).toContain('startDiscoverSweep()');
    });

    it('the sweep goes on past an item that cannot be brought in line, and says so in the log', async () => {
      const pages: string[] = [];
      for (let n = 0; n < 2; n++) {
        const id = await artifact(sara);
        await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
        await publishAndList(id, sara, 2);
        // Cleared by something that does not know about Discover: each is a listing the sweep must take off
        await prisma.artifact.update({ where: { id }, data: { publishedVersion: null, publishedTitle: null } });
        pages.push(id);
      }
      const real = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
      let calls = 0;
      const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((...args: unknown[]) => {
        calls += 1;
        return calls === 1 ? Promise.reject(new Error('this one cannot be done')) : real(...args);
      }) as never);
      const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        // Not a failure of the sweep, and it says how many it did
        expect(await reconcileMissing(500, at(1))).toBe(1);
        expect(log).toHaveBeenCalledWith(expect.stringContaining('[Discover] Could not bring'), 'this one cannot be done');
      } finally {
        spy.mockRestore();
        log.mockRestore();
      }
      // One of the two was brought in line; the one that failed is done by the next run
      const states = await Promise.all(pages.map((one) => stateOf(art(one), 2)));
      expect([...states].sort()).toEqual(['off', 'on_discover']);
      expect(await reconcileMissing(500, at(2))).toBe(1);
      expect(await Promise.all(pages.map((one) => stateOf(art(one), 2)))).toEqual(['off', 'off']);
    });

    it('a passing check decides about its suggested shelf from ONE read: a retirement that lands after it does not refuse the pass', async () => {
      const suggested = await newShelf('Retired during the check');
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      const asked = (await listing(art(id), 2))!;
      const real = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
      let fired = false;
      const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, options?: unknown) => {
        if (fired || typeof fn !== 'function') return real(fn, options);
        return real(
          (tx: { discoverShelf: { findUnique: (...args: unknown[]) => Promise<unknown> } }) =>
            (fn as (client: unknown) => Promise<unknown>)(
              new Proxy(tx, {
                get(target, key, receiver) {
                  if (key !== 'discoverShelf') return Reflect.get(target, key, receiver);
                  return new Proxy(target.discoverShelf, {
                    get(model, name) {
                      if (name !== 'findUnique') return Reflect.get(model, name);
                      return async (...args: unknown[]) => {
                        const found = await model.findUnique(...args);
                        if (!fired) {
                          // The shelf is retired in another step right after it was read
                          fired = true;
                          await retireShelf(suggested.id, null, NOW);
                        }
                        return found;
                      };
                    },
                  });
                },
              }),
            ),
          options,
        );
      }) as never);
      try {
        expect(await acceptCheckResult({ listingId: asked.id, epoch: asked.epoch, outcome: passes(suggested.id) }, answerTime(asked))).toMatchObject({ accepted: true, state: 'on_discover' });
      } finally {
        spy.mockRestore();
      }
      expect(fired).toBe(true);
      // Listed in New (the retired shelf is no place to show it on)
      expect(await inNewFor(art(id))).toHaveLength(1);
    });
  });

  describe('shelves', () => {
    it('start with Games and Other, with a label in each language, and a plain edit changes a label only', async () => {
      const seeded = await listShelves();
      const games = seeded.find((one) => one.slug === 'games');
      expect(games).toMatchObject({ label: { en: 'Games', ar: expect.stringMatching(/\S/) }, retired: false });
      expect(seeded.find((one) => one.slug === 'other')).toBeTruthy();
      const extra = await newShelf('Music');
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true, shelf: { shelfId: extra.id } as never }, ctx());
      await publishAndList(id, sara, 2);
      const before = await listing(art(id), 2);
      await updateShelf(extra.id, { labelEn: 'Songs', labelAr: 'أغاني', aliases: ['Tunes ', 'tunes'] }, null);
      const renamed = (await listShelves()).find((one) => one.id === extra.id);
      expect(renamed).toMatchObject({ slug: extra.slug, label: { en: 'Songs', ar: 'أغاني' }, aliases: ['tunes'] });
      // Nothing about the item moved
      expect(await listing(art(id), 2)).toMatchObject({ state: 'on_discover', epoch: before!.epoch });
      expect((await listOnDiscover({ shelf: extra.id }, NOW)).items.map((one) => one.subjectId)).toEqual([id]);
    });

    it('keeps one word for one shelf', async () => {
      const first = await newShelf('Art');
      await updateShelf(first.id, { aliases: ['paint'] }, null);
      await expect(createShelf({ slug: `art-${tag}`, labelEn: 'Again', labelAr: 'x', aliases: [] }, null)).rejects.toMatchObject({ code: 'slug_taken' });
      await expect(createShelf({ slug: `paint-${tag}`, labelEn: 'Paint', labelAr: 'x', aliases: ['PAINT'] }, null).then((made) => shelvesMade.push(made.id))).rejects.toMatchObject({ code: 'alias_taken' });
      await expect(updateShelf(first.id, { aliases: ['games'] }, null)).rejects.toMatchObject({ code: 'alias_taken' });
    });

    it('lock beats maker beats automatic; "None" is an answer of its own; "auto" gives the choice back', async () => {
      const [games, other] = [await shelf('games'), await shelf('other')];
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      await answer(art(id), 2, passes(games));
      const itemId = (await discoverStatus(art(id))).itemId!;
      const shelfNow = async () => (await discoverStatus(art(id))).shelf;
      // Automatic only
      expect(await shelfNow()).toMatchObject({ chosen: games, source: 'auto' });
      // The maker's answer wins over automatic
      await setArtifactDiscover(id, viewer(sara), { shelf: { shelfId: other } as never }, ctx());
      expect(await shelfNow()).toMatchObject({ chosen: other, source: 'maker' });
      // "None (New only)" is an answer: no shelf, and it does not fall back to the automatic one
      await setArtifactDiscover(id, viewer(sara), { shelf: 'none' }, ctx());
      expect(await shelfNow()).toMatchObject({ chosen: null, source: 'maker', maker: { state: 'none' } });
      expect((await listOnDiscover({ shelf: games }, NOW)).items.map((one) => one.subjectId)).not.toContain(id);
      expect((await inNew()).map((one) => one.subjectId)).toContain(id);
      // An admin lock wins over the maker, and says who set it
      await lockShelf(itemId, games, sara.id, NOW);
      expect(await shelfNow()).toMatchObject({ chosen: games, source: 'lock', lock: { state: 'shelf', shelfId: games, by: 'universe' } });
      expect((await listOnDiscover({ shelf: games }, NOW)).items.map((one) => one.subjectId)).toContain(id);
      // The maker may still say what they want; the lock keeps winning
      await setArtifactDiscover(id, viewer(sara), { shelf: { shelfId: other } as never }, ctx());
      expect(await shelfNow()).toMatchObject({ chosen: games, source: 'lock' });
      // A lock on None is a lock too
      await lockShelf(itemId, null, sara.id, NOW);
      expect(await shelfNow()).toMatchObject({ chosen: null, source: 'lock', lock: { state: 'none' } });
      await unlockShelf(itemId, sara.id);
      expect(await shelfNow()).toMatchObject({ chosen: other, source: 'maker', lock: null });
      // "Use automatic choice" resets the maker's answer
      await setArtifactDiscover(id, viewer(sara), { shelf: 'auto' }, ctx());
      expect(await shelfNow()).toMatchObject({ chosen: games, source: 'auto', maker: { state: 'unanswered', shelfId: null } });
    });

    it('the SQL that lists a shelf and resolveShelf agree, for every combination', async () => {
      const [games, other] = [await shelf('games'), await shelf('other')];
      const retired = await newShelf('Old');
      await retireShelf(retired.id, null, NOW);
      const choices = [
        { auto: null, maker: ['unanswered', null], lock: ['unlocked', null] },
        { auto: games, maker: ['unanswered', null], lock: ['unlocked', null] },
        { auto: games, maker: ['none', null], lock: ['unlocked', null] },
        { auto: games, maker: ['shelf', other], lock: ['unlocked', null] },
        { auto: games, maker: ['shelf', other], lock: ['shelf', games] },
        { auto: games, maker: ['shelf', other], lock: ['none', null] },
        { auto: games, maker: ['shelf', retired.id], lock: ['unlocked', null] },
        { auto: retired.id, maker: ['unanswered', null], lock: ['unlocked', null] },
      ] as const;
      const owner = sara;
      for (const [index, choice] of choices.entries()) {
        const id = await artifact(owner);
        await setArtifactDiscover(id, viewer(owner), { on: true }, ctx());
        await publishArtifact(id, viewer(owner), { version: 2 }, ctx());
        await answer(art(id), 2, passes());
        await prisma.discoverItem.update({
          where: { artifactId: id },
          data: { shelfAutoId: choice.auto, makerShelfState: choice.maker[0], makerShelfId: choice.maker[1], lockState: choice.lock[0], lockShelfId: choice.lock[1] },
        });
        const facts = { shelfAutoId: choice.auto, makerShelfState: choice.maker[0], makerShelfId: choice.maker[1], lockState: choice.lock[0], lockShelfId: choice.lock[1] };
        const expected = resolveShelf(facts, new Set([retired.id])).shelfId;
        const listed = (await inNew()).find((one) => one.subjectId === id);
        expect({ index, shelfId: listed?.shelfId }).toEqual({ index, shelfId: expected });
        expect((await discoverStatus(art(id))).shelf.chosen).toBe(expected);
        if (expected) expect((await listOnDiscover({ shelf: expected }, NOW)).items.map((one) => one.subjectId)).toContain(id);
      }
    });

    it('a retired shelf sends its items to New, and nothing is moved for them', async () => {
      const gone = await newShelf('Soon gone');
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true, shelf: { shelfId: gone.id } as never }, ctx());
      await publishAndList(id, sara, 2);
      expect((await listOnDiscover({ shelf: gone.id }, NOW)).items).toHaveLength(1);
      await retireShelf(gone.id, null, NOW);
      await retireShelf(gone.id, null, NOW);
      expect((await listOnDiscover({ shelf: gone.id }, NOW)).items).toHaveLength(0);
      expect((await inNewFor(art(id))).map((one) => one.shelfId)).toEqual([null]);
      // The choice is still recorded, so remapping is a deliberate step
      expect((await discoverStatus(art(id))).shelf.maker).toEqual({ state: 'shelf', shelfId: gone.id });
      // A retired shelf cannot be picked
      const another = await artifact(sara);
      await expect(setArtifactDiscover(another, viewer(sara), { shelf: { shelfId: gone.id } as never }, ctx())).rejects.toBeInstanceOf(DiscoverError);
    });

    it('a new version clears only the automatic suggestion; the maker’s answer and the lock stay; moving between shelves restarts nothing', async () => {
      const [games, other] = [await shelf('games'), await shelf('other')];
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true, shelf: { shelfId: other } as never }, ctx());
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      await answer(art(id), 2, passes(games));
      const itemId = (await discoverStatus(art(id))).itemId!;
      await lockShelf(itemId, games, sara.id, NOW);
      const before = await listing(art(id), 2);
      // Moving between shelves: only the shelf columns change
      await setArtifactDiscover(id, viewer(sara), { shelf: 'none' }, ctx());
      expect(await listing(art(id), 2)).toMatchObject({ state: 'on_discover', epoch: before!.epoch });
      await setArtifactDiscover(id, viewer(sara), { shelf: { shelfId: other } as never }, ctx());
      // A new version
      await publishArtifact(id, viewer(sara), { version: 3 }, ctx());
      const status = await discoverStatus(art(id));
      expect(status.shelf).toMatchObject({ auto: null, maker: { state: 'shelf', shelfId: other }, lock: { state: 'shelf', shelfId: games } });
      // Every move was logged, with no content in it
      const events = await prisma.discoverEvent.findMany({ where: { itemId }, orderBy: { createdAt: 'asc' } });
      expect(events.filter((one) => one.kind === 'listing').length).toBeGreaterThanOrEqual(4);
      expect(events.some((one) => one.kind === 'lock')).toBe(true);
      expect(JSON.stringify(events.map((one) => one.data))).not.toMatch(/Quest board|<p>/);
    });

    it('is managed by super admins only, through the admin routes', async () => {
      (getSessionUser as jest.Mock).mockResolvedValue({ id: sara.id, email: sara.email, name: 'x', isSuperAdmin: false });
      expect((await getShelves(call('GET', '/api/admin/discover/shelves'))).status).toBe(403);
      expect((await postShelf(call('POST', '/api/admin/discover/shelves', { slug: `x-${tag}`, labelEn: 'X', labelAr: 'س' }))).status).toBe(403);
      const before = process.env.SUPER_ADMINS;
      process.env.SUPER_ADMINS = sara.email;
      try {
        const made = await postShelf(call('POST', '/api/admin/discover/shelves', { slug: `route-${tag}`, labelEn: 'Route', labelAr: 'مسار' }));
        expect(made.status).toBe(201);
        shelvesMade.push((await made.json()).shelf.id);
        const bad = await postShelf(call('POST', '/api/admin/discover/shelves', { slug: 'Not A Slug', labelEn: 'X', labelAr: 'س' }));
        expect(bad.status).toBe(400);
      } finally {
        if (before === undefined) delete process.env.SUPER_ADMINS;
        else process.env.SUPER_ADMINS = before;
      }
    });
  });

  describe('what CodeRabbit found on the release PR (#1104), fourth pass', () => {
    const copyOf = async (owner: Person, from: string) => {
      const id = await artifact(owner);
      await prisma.artifact.update({ where: { id }, data: { copiedFromId: from, copyAncestors: [from] } });
      return id;
    };
    const real = () => prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
    /** The first transaction goes through, every one after it fails: a hold or a release whose own step is saved and whose reach fails. */
    const failAfterFirst = (spy: jest.SpyInstance, through: (...args: unknown[]) => Promise<unknown>) => {
      let calls = 0;
      spy.mockImplementation(((...args: unknown[]) => {
        calls += 1;
        return calls > 1 ? Promise.reject(new Error('the database went away')) : through(...args);
      }) as never);
    };
    /** Two Bricks, the first held by Universe, the second approved; then the first is changed to have the content of the second, ready to be shared. */
    const twins = async (label: string) => {
      const make = (instructions: string) => createBrick({ ownerId: sara.id, name: `Round Four ${label}`, description: 'Keeps recipes', characterTextureId: 'brick-red', chatInstructions: instructions, hello: 'Hi' });
      const held = await make(`Keep ${label} recipes.`);
      const other = await make(`Keep ${label} other recipes.`);
      const heldTemplate = await share(held.id, sara);
      await setTemplateDiscover(held.id, sara.id, { on: true });
      expect(await answer(tpl(heldTemplate), 1)).toMatchObject({ accepted: true });
      await holdListing((await listing(tpl(heldTemplate), 1))!.id, 'policy', omar.id, NOW);
      const otherTemplate = await share(other.id, sara);
      await setTemplateDiscover(other.id, sara.id, { on: true });
      expect(await answer(tpl(otherTemplate), 1)).toMatchObject({ accepted: true, state: 'on_discover' });
      await prisma.bot.update({ where: { id: held.id }, data: { chatInstructions: `Keep ${label} other recipes.` } });
      return { held, other, heldTemplate, otherTemplate };
    };
    /** Runs `run` and, right after the share's own step has committed and before anything reaches the templates, `afterShare`. */
    const withReachHeldUntil = async <T>(run: () => Promise<T>, afterShare: (spy: jest.SpyInstance, through: (...args: unknown[]) => Promise<unknown>) => Promise<void>): Promise<T> => {
      const through = real();
      const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((...args: unknown[]) =>
        through(...args).then(async (value) => {
          if (value && typeof value === 'object' && 'held' in value && (value as { held: unknown }).held) {
            spy.mockImplementation(through as never);
            await afterShare(spy, through);
          }
          return value;
        })) as never);
      try {
        return await run();
      } finally {
        spy.mockRestore();
      }
    };

    it('1: a check that passed after the hold was released stands, whatever reaches the template later', async () => {
      const { held, other, heldTemplate, otherTemplate } = await twins('Passed After');
      try {
        await withReachHeldUntil(
          () => share(held.id, sara),
          async () => {
            // Universe releases the hold before the share reaches the template; the release asks the template again, and the new check passes
            expect(await releaseHold((await listing(tpl(heldTemplate), 2))!.id, omar.id, later(1))).toBe(true);
            const again = (await listing(tpl(otherTemplate), 1))!;
            expect(again.state).toBe('checking');
            expect(await acceptCheckResult({ listingId: again.id, epoch: again.epoch, outcome: passes() }, later(2))).toMatchObject({ accepted: true, state: 'on_discover' });
          },
        );
        // The share reached the template afterwards (and the sweep too): the approval given after the release is still there, and listed
        expect(await listing(tpl(otherTemplate), 1)).toMatchObject({ state: 'on_discover', epoch: 2 });
        expect(await inNewFor(tpl(otherTemplate))).toHaveLength(1);
        expect(await reconcileMissing(500, later(3))).toBe(0);
        expect(await listing(tpl(otherTemplate), 1)).toMatchObject({ state: 'on_discover', epoch: 2 });
      } finally {
        await dropBricks({ where: { id: { in: [held.id, other.id] } } });
      }
    });

    it('3: a template whose content was held and released, while everything that should have reached it failed, is never listed on its old approval, and the sweep finds it', async () => {
      const { held, other, heldTemplate, otherTemplate } = await twins('Failed Reach');
      const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        await withReachHeldUntil(
          () => share(held.id, sara),
          async (spy, through) => {
            // Universe releases the hold, and the step that reaches the templates fails (for the release, and then for the share)
            failAfterFirst(spy, through);
            await expect(releaseHold((await listing(tpl(heldTemplate), 2))!.id, omar.id, later(1))).rejects.toThrow('the database went away');
          },
        );
        // The template was never told; its old approval is older than the release: in no list, not asked of the check engine
        expect(await stateOf(tpl(otherTemplate), 1)).toBe('on_discover');
        expect(await inNewFor(tpl(otherTemplate))).toHaveLength(0);
        // The row that holds the content outlived the release: the sweep finds the template and asks it again
        expect((await prisma.discoverHold.findMany({ where: { sourceId: heldTemplate } })).every((row) => row.releasedAt !== null)).toBe(true);
        expect(await reconcileMissing(500, later(2))).toBeGreaterThanOrEqual(1);
        expect(await listing(tpl(otherTemplate), 1)).toMatchObject({ state: 'checking' });
        expect(await inNewFor(tpl(otherTemplate))).toHaveLength(0);
      } finally {
        log.mockRestore();
        await dropBricks({ where: { id: { in: [held.id, other.id] } } });
      }
    });

    it('3: the same for a copy of a page: a hold that never reached it and was released asks its older approval again, and a hold on again holds it', async () => {
      const original = await artifact(sara);
      await setArtifactDiscover(original, viewer(sara), { on: true }, ctx());
      await publishAndList(original, sara, 2);
      const copy = await copyOf(omar, original);
      await setArtifactDiscover(copy, viewer(omar), { on: true }, ctx());
      await publishAndList(copy, omar, 2);
      const originalListing = (await listing(art(original), 2))!;
      // The hold is put on and what it reaches fails: the copy keeps an approval it must not have, but is in no list
      const through = real();
      const spy = jest.spyOn(prisma, '$transaction');
      failAfterFirst(spy, through);
      try {
        await expect(holdListing(originalListing.id, 'policy', omar.id, NOW)).rejects.toThrow('the database went away');
      } finally {
        spy.mockRestore();
      }
      expect(await stateOf(art(copy), 2)).toBe('on_discover');
      expect(await inNewFor(art(copy))).toHaveLength(0);
      // Released: the copy never was held in its listing, and its approval is older than the release
      expect(await releaseHold(originalListing.id, omar.id, at(3000))).toBe(true);
      expect(await listing(art(copy), 2)).toMatchObject({ state: 'checking' });
      expect(await prisma.discoverHold.findMany({ where: { key: original, sourceId: original } })).toEqual([expect.objectContaining({ releasedAt: at(3000) })]);
      // The hold on again is a hold again (the row is not released any more) and reaches the copy
      await holdListing((await listing(art(original), 2))!.id, 'policy', omar.id, at(3001));
      expect(await prisma.discoverHold.count({ where: { key: original, releasedAt: null } })).toBe(1);
      expect(await stateOf(art(copy), 2)).toBe('needs_changes');
    });

    it('3: an item whose repair keeps failing stays hidden for as long as it takes (no row of a release is ever removed), and is repaired when it can', async () => {
      const original = await artifact(sara);
      const copy = await copyOf(omar, original);
      await setArtifactDiscover(copy, viewer(omar), { on: true }, ctx());
      await publishAndList(copy, omar, 2);
      const day = 24 * 60 * 60 * 1000;
      // The page it was copied from was held and released 31 days ago (a release after the approval, whatever the date says), and nothing has been
      // able to bring the copy in line since
      await prisma.discoverHold.create({ data: { kind: 'artifact', key: original, sourceId: original, reason: 'policy', releasedAt: new Date(Date.now() - 31 * day), releasedGen: (await prisma.discoverClock.findUniqueOrThrow({ where: { id: 'release' } })).value + 1 } });
      const through = real();
      const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, options?: unknown) => {
        if (typeof fn !== 'function') return through(fn, options);
        return through(
          (tx: Record<string, unknown>) =>
            (fn as (client: unknown) => Promise<unknown>)(
              new Proxy(tx, {
                get(target, key, receiver) {
                  if (key !== '$executeRaw') return Reflect.get(target, key, receiver);
                  return (strings: TemplateStringsArray, ...values: unknown[]) =>
                    values.includes(`discover:artifact:${copy}`) ? Promise.reject(new Error('this one cannot be done')) : (Reflect.get(target, key, receiver) as (...args: unknown[]) => Promise<unknown>).apply(target, [strings, ...values]);
                },
              }),
            ),
          options,
        );
      }) as never);
      const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        await runDiscoverSweep();
        await runDiscoverSweep();
      } finally {
        spy.mockRestore();
        log.mockRestore();
      }
      // Still the old approval, still not listed, and the row that says why is still there
      expect(await stateOf(art(copy), 2)).toBe('on_discover');
      expect(await inNewFor(art(copy))).toHaveLength(0);
      expect(await prisma.discoverHold.count({ where: { key: original, sourceId: original, releasedAt: { not: null } } })).toBe(1);
      // The repair works again: it is a new question
      await runDiscoverSweep();
      expect(await stateOf(art(copy), 2)).toBe('checking');
    });

    it('2: a maker who is banned from everywhere reading the status does not get a check made; one who is not does', async () => {
      const id = await artifact(omar);
      await setArtifactDiscover(id, viewer(omar), { on: true }, ctx());
      // An older Orbit publishes it without making the listing
      await prisma.artifact.update({ where: { id }, data: { publishedVersion: 2, publishedTitle: 'Quest board' } });
      const ban = await prisma.ban.create({ data: { userId: omar.id, worldId: null, universeId: null, isActive: true, reason: 'test' } });
      try {
        expect(await discoverStatus(art(id), at(1))).toMatchObject({ state: 'not_listed', version: 2, reason: { code: 'unavailable' } });
        expect(await listings(art(id))).toHaveLength(0);
        // The sweep leaves it too, until the ban ends
        expect(await reconcileMissing(500, at(1))).toBe(0);
        expect(await listings(art(id))).toHaveLength(0);
      } finally {
        await prisma.ban.delete({ where: { id: ban.id } });
      }
      expect(await discoverStatus(art(id), at(2))).toMatchObject({ state: 'checking', version: 2 });
      expect(await listings(art(id))).toHaveLength(1);
    });

    it('4: the sweep goes on after a full batch with an item that fails, passes over it, and counts what it did', async () => {
      const pages: string[] = [];
      for (let n = 0; n < 3; n++) {
        const id = await artifact(sara);
        await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
        await publishAndList(id, sara, 2);
        // Cleared by something that does not know about Discover: each is a listing the sweep must take off
        await prisma.artifact.update({ where: { id }, data: { publishedVersion: null, publishedTitle: null } });
        pages.push(id);
      }
      const through = real();
      let attempts = 0;
      const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, options?: unknown) => {
        if (typeof fn !== 'function') return through(fn, options);
        return through(
          (tx: Record<string, unknown>) =>
            (fn as (client: unknown) => Promise<unknown>)(
              new Proxy(tx, {
                get(target, key, receiver) {
                  if (key !== '$executeRaw') return Reflect.get(target, key, receiver);
                  // The lock every item's step takes first: it fails for the first page, every time it is asked
                  return (strings: TemplateStringsArray, ...values: unknown[]) => {
                    if (values.includes(`discover:artifact:${pages[0]}`)) {
                      attempts += 1;
                      return Promise.reject(new Error('this one cannot be done'));
                    }
                    return (Reflect.get(target, key, receiver) as (...args: unknown[]) => Promise<unknown>).apply(target, [strings, ...values]);
                  };
                },
              }),
            ),
          options,
        );
      }) as never);
      const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const before = { ...sweepLimits };
      sweepLimits.batch = 2;
      try {
        // Two of the three in a full batch of two, one of them failing: the round is full, so the sweep goes on and does the third
        expect(await runDiscoverSweep()).toBe(2);
        expect(attempts).toBe(1);
      } finally {
        Object.assign(sweepLimits, before);
        spy.mockRestore();
        log.mockRestore();
      }
      expect(await Promise.all(pages.map((one) => stateOf(art(one), 2)))).toEqual(['on_discover', 'off', 'off']);
    });

    it('5: a callback that throws at once does not escape the timer and does not stop it', async () => {
      jest.useFakeTimers();
      const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        stopDiscoverSweep();
        let calls = 0;
        startDiscoverSweep(() => {
          calls += 1;
          throw new Error('thrown at once');
        }, 1000);
        await jest.advanceTimersByTimeAsync(3500);
        // Asked at every tick: the guard against two runs at once is let go of
        expect(calls).toBe(3);
        expect(log).toHaveBeenCalledWith('[Discover] Sweep failed:', 'thrown at once');
      } finally {
        stopDiscoverSweep();
        log.mockRestore();
        jest.useRealTimers();
      }
    });

    it('6: the column of released holds comes from a migration of its own, with the lock limit on, and the two deployed migrations were not touched', async () => {
      const dir = (name: string) => readFileSync(join(process.cwd(), `prisma/migrations/${name}/migration.sql`), 'utf8');
      const sql = dir('20261215200000_discover_holds_released_at');
      expect(statementsWithoutTimeout(sql)).toEqual([]);
      expect(sql.indexOf("SET lock_timeout = '5s';")).toBeLessThan(sql.indexOf('ADD COLUMN'));
      expect(sql.lastIndexOf('RESET lock_timeout;')).toBeGreaterThan(sql.indexOf('CREATE INDEX'));
      expect(dir('20261211100000_discover_listing_core')).not.toContain('released_at');
      expect(dir('20261215180000_artifacts_copy_needs_source')).not.toContain('released_at');
      // The time a check was asked for: a migration of its own too
      const asked = dir('20261215220000_discover_check_requested_at');
      expect(statementsWithoutTimeout(asked)).toEqual([]);
      expect(asked.indexOf("SET lock_timeout = '5s';")).toBeLessThan(asked.indexOf('ADD COLUMN "check_requested_at"'));
      expect(asked.lastIndexOf('RESET lock_timeout;')).toBeGreaterThan(asked.indexOf('ADD COLUMN'));
      expect(sql).not.toContain('check_requested_at');
      const columns = await prisma.$queryRaw<Array<{ column_name: string; is_nullable: string }>>`SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'discover_holds' AND column_name = 'released_at'`;
      expect(columns).toEqual([{ column_name: 'released_at', is_nullable: 'YES' }]);
    });

    it('6: the check of the lock limit sees the limit changed or switched off before a foreign key, and a limit put back', () => {
      const sql = readFileSync(join(process.cwd(), 'prisma/migrations/20261211100000_discover_listing_core/migration.sql'), 'utf8');
      const firstKey = sql.indexOf('ALTER TABLE "discover_items" ADD CONSTRAINT');
      const withBefore = (statement: string) => `${sql.slice(0, firstKey)}${statement}\n${sql.slice(firstKey)}`;
      for (const override of ["SET lock_timeout = '0';", 'SET lock_timeout = 0;', 'SET lock_timeout TO 0;', "SET LOCAL lock_timeout = '0ms';", 'SET lock_timeout = DEFAULT;', "set lock_timeout='1h';", 'RESET ALL;', "  SET lock_timeout = '0';", '\tRESET ALL;', '    RESET lock_timeout;']) {
        const found = statementsWithoutTimeout(withBefore(override));
        expect({ override, found: found.length > 0, onlyKeys: found.every((one) => one.includes('ADD CONSTRAINT')) }).toEqual({ override, found: true, onlyKeys: true });
      }
      // Indented lines count the same: an indented DDL statement without the limit is found, and an indented limit protects what follows it
      const unprotected = `RESET lock_timeout;\n  ALTER TABLE "discover_items" ADD COLUMN "x" TEXT;\n\tCREATE INDEX "x_idx" ON "discover_items"("x");\n`;
      expect(statementsWithoutTimeout(unprotected)).toEqual(['ALTER TABLE "discover_items" ADD COLUMN "x" TEXT;', 'CREATE INDEX "x_idx" ON "discover_items"("x");']);
      expect(statementsWithoutTimeout(`  SET lock_timeout = '5s';\n${unprotected.split('\n').slice(1).join('\n')}`)).toEqual([]);
      expect(statementsWithoutTimeout(`SET lock_timeout = '5s';\n  RESET ALL;\n  ALTER TABLE "discover_items" ADD COLUMN "x" TEXT;`)).toEqual(['ALTER TABLE "discover_items" ADD COLUMN "x" TEXT;']);
      // The limit put back before the key is a limit
      expect(statementsWithoutTimeout(withBefore("SET lock_timeout = '0';\nSET lock_timeout = '5s';"))).toEqual([]);
      expect(statementsWithoutTimeout(sql)).toEqual([]);
    });
  });

  describe('what CodeRabbit found on the release PR (#1104), fifth pass', () => {
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const real = () => prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
    const copyOf = async (owner: Person, from: string, ancestors: string[] = [from]) => {
      const id = await artifact(owner);
      await prisma.artifact.update({ where: { id }, data: { copiedFromId: from, copyAncestors: ancestors } });
      return id;
    };
    const listed = async (id: string, owner: Person) => {
      await setArtifactDiscover(id, viewer(owner), { on: true }, ctx());
      await publishAndList(id, owner, 2);
    };
    /** A page a, its copy b, and a copy c of b, all listed, then Universe holds a: all three are "needs changes". */
    const heldChain = async () => {
      const a = await artifact(sara);
      await listed(a, sara);
      const b = await copyOf(omar, a);
      await listed(b, omar);
      const c = await copyOf(sara, b, [a, b]);
      await listed(c, sara);
      const aListing = (await listing(art(a), 2))!;
      await holdListing(aListing.id, 'policy', omar.id, NOW);
      expect(await Promise.all([b, c].map((one) => stateOf(art(one), 2)))).toEqual(['needs_changes', 'needs_changes']);
      return { a, b, c, aListing };
    };
    const activeRows = (source: string) => prisma.discoverHold.count({ where: { sourceId: source, releasedAt: null } });

    it('1: a release takes its moment when it has the lock, so an approval committed while it waited comes out older than it', async () => {
      const original = await artifact(sara);
      await listed(original, sara);
      const copy = await copyOf(omar, original);
      await listed(copy, omar);
      const originalListing = (await listing(art(original), 2))!;
      // The hold is on and what it reaches fails: the copy keeps its approval (but is in no list)
      const through = real();
      const spy = jest.spyOn(prisma, '$transaction');
      let calls = 0;
      spy.mockImplementation(((...args: unknown[]) => (++calls > 1 ? Promise.reject(new Error('the database went away')) : through(...args))) as never);
      try {
        await expect(holdListing(originalListing.id, 'policy', omar.id, NOW)).rejects.toThrow('the database went away');
      } finally {
        spy.mockRestore();
      }
      // Another step has the page's lock; the release is asked for and waits
      let free!: () => void;
      let locked!: () => void;
      const gate = new Promise<void>((resolve) => (free = resolve));
      const isLocked = new Promise<void>((resolve) => (locked = resolve));
      const holder = prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`discover:artifact:${original}`}))`;
        locked();
        await gate;
      });
      await isLocked;
      const releasing = releaseHold(originalListing.id, omar.id);
      await sleep(100);
      // While it waits, the copy is approved (this is committed before the release has its turn)
      await prisma.discoverListing.updateMany({ where: { item: { artifactId: copy } }, data: { state: 'on_discover', listedAt: new Date() } });
      await sleep(30);
      free();
      await holder;
      expect(await releasing).toBe(true);
      // The approval is older than the release: asked again
      expect(await stateOf(art(copy), 2)).toBe('checking');
      // And an approval given after the release stands
      const again = (await listing(art(copy), 2))!;
      expect(await acceptCheckResult({ listingId: again.id, epoch: again.epoch, outcome: passes() }, later(5))).toMatchObject({ accepted: true, state: 'on_discover' });
      await reconcileMissing(500, later(6));
      expect(await listing(art(copy), 2)).toMatchObject({ state: 'on_discover', epoch: again.epoch });
    });

    it('1: an answer given without a time is stamped when it has the lock, never before it waited', async () => {
      const id = await artifact(sara);
      await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
      await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
      const asked = (await listing(art(id), 2))!;
      let free!: () => void;
      let locked!: () => void;
      const gate = new Promise<void>((resolve) => (free = resolve));
      const isLocked = new Promise<void>((resolve) => (locked = resolve));
      const holder = prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`discover:artifact:${id}`}))`;
        locked();
        await gate;
      });
      await isLocked;
      const answering = acceptCheckResult({ listingId: asked.id, epoch: asked.epoch, outcome: passes() });
      await sleep(100);
      const whenItHadTheLock = new Date();
      free();
      await holder;
      expect(await answering).toMatchObject({ accepted: true, state: 'on_discover' });
      expect((await listing(art(id), 2))!.listedAt!.getTime()).toBeGreaterThanOrEqual(whenItHadTheLock.getTime());
    });

    it('2: deleting a copy in the middle of a chain while its original is released leaves no live hold behind, whichever comes first', async () => {
      const { a, b, c, aListing } = await heldChain();
      // The delete has read the hold on a; the release of a commits; the delete goes on to write
      let releasing: Promise<boolean> | null = null;
      await prisma.$transaction(async (tx) => {
        const spied = new Proxy(tx, {
          get(target, key, receiver) {
            if (key !== 'discoverHold') return Reflect.get(target, key, receiver);
            return new Proxy(target.discoverHold, {
              get(model, name) {
                if (name !== 'findMany') return Reflect.get(model, name);
                return async (...args: unknown[]) => {
                  const rows = await (model.findMany as (...a: unknown[]) => Promise<unknown[]>)(...args);
                  if (!releasing && rows.length > 0) {
                    releasing = releaseHold(aListing.id, omar.id, at(3000));
                    // Until its own step has committed (what it reaches waits for this delete, which is fine)
                    for (let waited = 0; waited < 100 && (await prisma.discoverHold.count({ where: { sourceId: a, releasedAt: { not: null } } })) === 0; waited++) await sleep(50);
                  }
                  return rows;
                };
              },
            });
          },
        });
        await retireDiscoverOf(spied, art(b), at(3000));
      });
      expect(await releasing).toBe(true);
      // Nothing is held on a's account any more, and the copy of the copy is free
      expect(await activeRows(a)).toBe(0);
      expect(await stateOf(art(c), 2)).toBe('checking');
    });

    it('2: the same when the delete comes first: the release marks the row the delete wrote', async () => {
      const { a, b, c, aListing } = await heldChain();
      await prisma.$transaction((tx) => retireDiscoverOf(tx, art(b), at(3000)));
      expect(await prisma.discoverHold.count({ where: { key: b, sourceId: a, releasedAt: null } })).toBe(1);
      expect(await releaseHold(aListing.id, omar.id, at(3001))).toBe(true);
      expect(await activeRows(a)).toBe(0);
      expect(await stateOf(art(c), 2)).toBe('checking');
    });

    it('2: a delete that holds its rows and has written its inherited row before the release starts is waited for, and the release marks that row too', async () => {
      const { a, b, c, aListing } = await heldChain();
      let releasing: Promise<boolean> | null = null;
      await prisma.$transaction(async (tx) => {
        await retireDiscoverOf(tx, art(b), at(3000));
        // The row for the copy of the copy is written and not committed; the release starts now and has to wait for the delete
        expect(await tx.discoverHold.count({ where: { key: b, sourceId: a, releasedAt: null } })).toBe(1);
        releasing = releaseHold(aListing.id, omar.id, at(3000));
        await sleep(400);
        expect(await prisma.discoverHold.count({ where: { sourceId: a, releasedAt: { not: null } } })).toBe(0);
      });
      expect(await releasing).toBe(true);
      // The release saw what the delete wrote, after it committed: nothing is left on, and the copy of the copy is free
      expect(await activeRows(a)).toBe(0);
      expect(await stateOf(art(c), 2)).toBe('checking');
    });

    it('2: a release and the delete of a copy that take rows of the same two sources from different directions do not deadlock', async () => {
      // x sorts before y: the delete takes x's rows then y's; the release of y (x was deleted, and still holds y through its row) must do the same
      const [x, y] = [await artifact(sara), await artifact(sara)].sort();
      await prisma.artifact.update({ where: { id: y }, data: { copiedFromId: x, copyAncestors: [x] } });
      const z = await copyOf(sara, y, [x, y]);
      for (const id of [x, y, z]) await listed(id, sara);
      await holdListing((await listing(art(x), 2))!.id, 'policy', omar.id, NOW);
      const yListing = (await listing(art(y), 2))!;
      await holdListing(yListing.id, 'policy', omar.id, NOW);
      await deleteArtifact(x, viewer(sara), ctx(at(2)));
      // The release has taken the rows it takes first; the delete of z starts, and waits for them; then the release goes on
      const through = real();
      let paused = false;
      // The retirement says when it has started (inside its own transaction); the release waits for that signal and for the retirement to be
      // blocked on the rows the release holds, and fails the test when either never comes
      let retiring: Promise<unknown> | null = null;
      let retirementStarted!: (pid: number) => void;
      const started = new Promise<number>((resolve) => (retirementStarted = resolve));
      const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, options?: unknown) => {
        if (paused || typeof fn !== 'function') return through(fn, options);
        paused = true;
        return through(
          (tx: Record<string, unknown>) =>
            (fn as (client: unknown) => Promise<unknown>)(
              new Proxy(tx, {
                get(target, key, receiver) {
                  if (key !== '$queryRaw') return Reflect.get(target, key, receiver);
                  return async (...args: unknown[]) => {
                    const answer = await (Reflect.get(target, key, receiver) as (...a: unknown[]) => Promise<unknown>).apply(target, args);
                    if (String((args[0] as TemplateStringsArray | undefined)?.join?.(' ')).includes('FOR UPDATE')) {
                      // The two backends are known by their process ids: the release's own and the retirement's, taken inside their transactions
                      const writerPid = await pidOf(target as never);
                      retiring = prisma.$transaction(async (other) => {
                        retirementStarted(await pidOf(other));
                        await retireDiscoverOf(other as never, art(z), at(3000));
                      });
                      retiring.catch(() => undefined);
                      const retirementPid = await readyUnlessFailed(started, retiring);
                      // The retirement is waiting for the rows THIS release holds: the database says so, by who blocks whom (no timer, and no
                      // other test's backend can stand in)
                      let blocked = false;
                      for (let tries = 0; tries < 400 && !blocked; tries++) {
                        blocked = await isBlockedBy(retirementPid, writerPid);
                        if (!blocked) await sleep(25);
                      }
                      expect(blocked).toBe(true);
                    }
                    return answer;
                  };
                },
              }),
            ),
          options,
        );
      }) as never);
      let released: PromiseSettledResult<unknown>;
      try {
        released = (await Promise.allSettled([releaseHold(yListing.id, omar.id, at(3001))]))[0];
      } finally {
        spy.mockRestore();
      }
      // The retirement was started by the release's own wait, and it is the real transaction that is awaited here
      const retirement = retiring as unknown as Promise<unknown> | null;
      expect(retirement).not.toBeNull();
      const retired = (await Promise.allSettled([retirement as Promise<unknown>]))[0];
      expect([released.status, retired.status]).toEqual(['fulfilled', 'fulfilled']);
      expect(await prisma.discoverHold.count({ where: { sourceId: { in: [x, y] }, releasedAt: null } })).toBe(0);
    });

    it('3: a release judges a check by the tick it was asked at, not by a time (a check that was delayed, or asked at the very millisecond of the release)', async () => {
      const original = await artifact(sara);
      await listed(original, sara);
      const copy = await copyOf(omar, original);
      await listed(copy, omar);
      const released = new Date(at(100).getTime() + 30_000);
      // Asked at this tick, due a minute later (a version that keeps coming back waits); the page it was copied from was released at the next one
      const tick = (await prisma.discoverClock.findUniqueOrThrow({ where: { id: 'release' } })).value;
      await prisma.discoverListing.updateMany({ where: { item: { artifactId: copy } }, data: { state: 'checking', epoch: 3, listedAt: null, askedGen: tick, checkQueuedAt: at(101) } });
      await prisma.discoverHold.create({ data: { kind: 'artifact', key: original, sourceId: original, reason: 'policy', releasedAt: released, releasedGen: tick + 1 } });
      expect(await reconcileMissing(500, at(102))).toBeGreaterThanOrEqual(1);
      expect(await listing(art(copy), 2)).toMatchObject({ state: 'checking', epoch: 4, askedGen: tick + 1 });
      // The new question was asked at the tick of the release: it stands
      expect(await listing(art(copy), 2)).toMatchObject({ state: 'checking', epoch: 4 });
      await reconcileMissing(500, at(103));
      expect(await listing(art(copy), 2)).toMatchObject({ state: 'checking', epoch: 4 });
    });
  });

  describe('what CodeRabbit found on the release PR (#1104), sixth pass', () => {
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const real = () => prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
    const copyOf = async (owner: Person, from: string, ancestors: string[] = [from]) => {
      const id = await artifact(owner);
      await prisma.artifact.update({ where: { id }, data: { copiedFromId: from, copyAncestors: ancestors } });
      return id;
    };
    const listed = async (id: string, owner: Person) => {
      await setArtifactDiscover(id, viewer(owner), { on: true }, ctx());
      await publishAndList(id, owner, 2);
    };
    const clock = async () => Number((await prisma.discoverClock.findUniqueOrThrow({ where: { id: 'release' } })).value);
    /** Waits (as long as it takes, up to 10 s) until the database shows what the test needs; fails the test when it never does. */
    const until = async (what: string, seen: () => Promise<boolean>) => {
      for (let tries = 0; tries < 400; tries++) {
        if (await seen()) return;
        await sleep(25);
      }
      throw new Error(`never happened: ${what}`);
    };
    const migration = () => readFileSync(join(process.cwd(), 'prisma/migrations/20261216100000_discover_release_clock/migration.sql'), 'utf8');

    it('1: the backfill of the release clock runs the real migration SQL in a transaction that is always rolled back, so no other fixture is touched', async () => {
      const sql = migration();
      const backfill = sql.slice(sql.indexOf('-- backfill:start'), sql.indexOf('-- backfill:end')).replace(/^--.*$/gm, '').trim();
      const updates = backfill.split(';').map((one) => one.trim()).filter(Boolean);
      expect(updates.length).toBeGreaterThanOrEqual(2);
      expect(updates.every((one) => one.startsWith('UPDATE '))).toBe(true);
      // A fixture of another test, committed: the backfill would reach it too (every open check), and must not keep it
      const bystander = await artifact(sara);
      await setArtifactDiscover(bystander, viewer(sara), { on: true }, ctx());
      await publishArtifact(bystander, viewer(sara), { version: 2 }, ctx());
      await prisma.discoverListing.updateMany({ where: { item: { artifactId: bystander } }, data: { askedGen: 7 } });
      const made = await artifact(sara);
      await setArtifactDiscover(made, viewer(sara), { on: true }, ctx());
      const item = await prisma.discoverItem.findUniqueOrThrow({ where: { artifactId: made } });
      const stop = new Error('rolled back on purpose');
      const key = `zz-backfill-${randomUUID()}`;
      let seen: { gens: Record<string, number | null>; holds: Record<string, number | null>; bystander: number | null } | null = null;
      await expect(
        prisma.$transaction(async (tx) => {
          const states = ['checking', 'on_discover', 'needs_changes', 'cant_verify', 'off'];
          for (const [index, state] of states.entries()) await tx.discoverListing.create({ data: { itemId: item.id, versionNumber: index + 1, state, epoch: 1, shownTitle: 'Quest board', askedGen: null } });
          await tx.discoverHold.create({ data: { kind: 'artifact', key, sourceId: `${key}-a`, reason: 'policy', releasedAt: new Date() } });
          await tx.discoverHold.create({ data: { kind: 'artifact', key, sourceId: `${key}-b`, reason: 'policy' } });
          for (const update of updates) await tx.$executeRawUnsafe(update);
          const rows = await tx.discoverListing.findMany({ where: { itemId: item.id } });
          const holds = await tx.discoverHold.findMany({ where: { key } });
          seen = {
            gens: Object.fromEntries(rows.map((row) => [row.state, row.askedGen])),
            holds: Object.fromEntries(holds.map((row) => [row.sourceId.slice(-1), row.releasedGen])),
            bystander: (await tx.discoverListing.findFirstOrThrow({ where: { item: { artifactId: bystander } } })).askedGen,
          };
          throw stop;
        }),
      ).rejects.toBe(stop);
      // Open approvals and questions start at tick 0 (every release that already happened is newer); a hold already released is the first release
      expect(seen).toEqual({ gens: { checking: 0, on_discover: 0, needs_changes: null, cant_verify: null, off: null }, holds: { a: 1, b: null }, bystander: 0 });
      // Nothing of it was kept: the bystander is as it was, and the fixtures are gone
      expect((await prisma.discoverListing.findFirstOrThrow({ where: { item: { artifactId: bystander } } })).askedGen).toBe(7);
      expect(await prisma.discoverListing.count({ where: { itemId: item.id } })).toBe(0);
      expect(await prisma.discoverHold.count({ where: { key } })).toBe(0);
    });

    it('the column migration of the cold sweep (242) keeps its ALTER inside the lock limit, and says how to roll it back', () => {
      const sql = readFileSync(join(process.cwd(), 'prisma/migrations/20261216150000_computer_files_save_began_at/migration.sql'), 'utf8');
      expect(statementsWithoutTimeout(sql)).toEqual([]);
      expect(sql).toMatch(/ADD COLUMN "files_save_began_at" TIMESTAMP\(3\)/);
      expect(sql).toContain('prisma migrate resolve --rolled-back 20261216150000_computer_files_save_began_at');
    });

    it('2: the lock limit check reads statements, so a reset and an ALTER on one line cannot hide the ALTER, and the new migration passes it', () => {
      const alter = 'ALTER TABLE "discover_items" ADD COLUMN "x" TEXT;';
      // Same line, every way round
      expect(statementsWithoutTimeout(`RESET lock_timeout; ${alter}`)).toEqual([alter]);
      expect(statementsWithoutTimeout(`SET lock_timeout = '5s'; RESET lock_timeout; ${alter}`)).toEqual([alter]);
      // A block comment between them hides nothing: the database still applies the reset
      expect(statementsWithoutTimeout(`SET lock_timeout = '5s'; /* note */ RESET lock_timeout; ${alter}`)).toEqual([alter]);
      expect(statementsWithoutTimeout(`SET lock_timeout = '5s';\n/* a reset; ${alter}\n   is only text */\n${alter}`)).toEqual([]);
      expect(statementsWithoutTimeout(`SET lock_timeout = '5s';\nRESET /* x */ lock_timeout;\n${alter}`)).toEqual([alter]);
      expect(statementsWithoutTimeout(`SET lock_timeout = '0'; ${alter}`)).toEqual([alter]);
      // Block comments nest: a RESET after the inner `*/` is outside every comment only when the outer one has ended
      expect(statementsWithoutTimeout(`SET lock_timeout = '5s';\n/* a /* b */ RESET lock_timeout; c */\n${alter}`)).toEqual([]);
      expect(statementsWithoutTimeout(`SET lock_timeout = '5s';\n/* a /* b */ c */ RESET lock_timeout;\n${alter}`)).toEqual([alter]);
      expect(statementsWithoutTimeout(`SET lock_timeout = '5s';\n/* a /* b /* c */ d */ e */ ${alter}`)).toEqual([]);
      expect(statementsWithoutTimeout(`SET lock_timeout = '5s'; RESET ALL; ${alter} CREATE INDEX "x_idx" ON "discover_items"("x");`)).toEqual([alter, 'CREATE INDEX "x_idx" ON "discover_items"("x");']);
      // The limit on protects what follows on the same line; a comment or a function body with a ; in it ends nothing
      expect(statementsWithoutTimeout(`SET lock_timeout = '5s'; ${alter} RESET lock_timeout;`)).toEqual([]);
      expect(statementsWithoutTimeout(`-- reset; ${alter}\nSET lock_timeout = '5s';\n${alter}`)).toEqual([]);
      // A line comment ends at the newline whatever it contains: `/*` in it opens nothing, so the RESET and the ALTER after it are statements
      expect(statementsWithoutTimeout(`SET lock_timeout = '5s';\n-- explain /* syntax\nRESET lock_timeout;\n${alter}`)).toEqual([alter]);
      expect(statementsWithoutTimeout(`SET lock_timeout = '5s';\n-- explain syntax\nRESET lock_timeout;\n${alter}`)).toEqual([alter]);
      // and `--` inside a block comment is only text: the comment still ends at its `*/`
      expect(statementsWithoutTimeout(`SET lock_timeout = '5s';\n/* a -- b */ RESET lock_timeout;\n${alter}`)).toEqual([alter]);
      // a `;` and a RESET inside a function body (not at the start of a statement, not behind a comment marker) end nothing: only the `$$` branch of the scanner blanks the body
      expect(statementsWithoutTimeout(`SET lock_timeout = '5s';\nCREATE FUNCTION f() RETURNS void AS $$ BEGIN NULL; RESET lock_timeout; END; $$ LANGUAGE plpgsql;\n${alter}`)).toEqual([]);
      // a `$$` inside a quoted string is text, not the start of a function body: what follows it is still read
      expect(statementsWithoutTimeout(`SET lock_timeout = '5s';\nCOMMENT ON TABLE a IS 'note $$';\nRESET lock_timeout;\n${alter}`)).toEqual([alter]);
      // (The doubled quote: 'it''s' reads as two strings that touch, which hide the same text, so this case does not tell the `''` rule from its absence; it is kept for the reading of the statement, not as proof of the rule)
      expect(statementsWithoutTimeout(`SET lock_timeout = '5s';\nCOMMENT ON TABLE a IS 'it''s a $$ note; RESET lock_timeout;';\n${alter}`)).toEqual([]);
      expect(statementsWithoutTimeout(`SET lock_timeout = '5s';\nCOMMENT ON TABLE "a$$" IS 'x';\nRESET lock_timeout;\n${alter}`)).toEqual([alter]);
      // `$tag$` inside an identifier is not a delimiter, whatever the letters before it are (PostgreSQL reads é$tag$ as ONE identifier, like e$tag$): what follows stays visible in both cases
      for (const name of ['e$tag$', 'é$tag$', '日本$tag$', 'e1$tag$']) expect(statementsWithoutTimeout(`SET lock_timeout = '5s';\nSELECT 1 AS ${name};\nRESET lock_timeout;\n${alter}`)).toEqual([alter]);
      // and a real dollar quote after such a name (a space between) still hides its body, with a non-ASCII tag too
      // (the RESET stands at the START of a statement inside the body, so only the tag being read as a delimiter hides it)
      expect(statementsWithoutTimeout(`SET lock_timeout = '5s';\nSELECT 1 AS é$tag$ , $é$ x;\nRESET lock_timeout;\n$é$;\n${alter}`)).toEqual([]);
      // a `--` or `/*` inside a string opens no comment
      expect(statementsWithoutTimeout(`SET lock_timeout = '5s';\nCOMMENT ON TABLE a IS 'a -- b /* c';\nRESET lock_timeout;\n${alter}`)).toEqual([alter]);
      // tagged dollar quotes are bodies too, and a `$$` inside one with another tag is part of it
      expect(statementsWithoutTimeout(`SET lock_timeout = '5s';\nCREATE FUNCTION f() RETURNS void AS $fn$ BEGIN NULL; RESET lock_timeout; x := $$a$$; END; $fn$ LANGUAGE plpgsql;\n${alter}`)).toEqual([]);
      expect(statementsWithoutTimeout(`SET lock_timeout = '5s';\nCREATE FUNCTION f() RETURNS void AS $fn$ BEGIN NULL; END; $fn$ LANGUAGE plpgsql;\nRESET lock_timeout;\n${alter}`)).toEqual([alter]);
      // a tag of up to 63 characters (the most PostgreSQL keeps) is read whole: a body that sets the limit inside it does not set it for the statement after it
      for (const length of [62, 63, 64]) {
        const tag = `$${'t'.repeat(length)}$`;
        expect(statementsWithoutTimeout(`CREATE FUNCTION f() RETURNS void AS ${tag} BEGIN PERFORM 1; SET lock_timeout = '5s'; END; ${tag} LANGUAGE plpgsql;\n${alter}`)).toEqual([alter]);
      }
      // neither marker means anything inside a function body
      expect(statementsWithoutTimeout(`CREATE FUNCTION f() RETURNS void AS $$ BEGIN /* RESET lock_timeout; END; $$ LANGUAGE plpgsql;\nSET lock_timeout = '5s';\n${alter}`)).toEqual([]);
      expect(statementsWithoutTimeout(`CREATE FUNCTION f() RETURNS void AS $$ BEGIN RESET lock_timeout; END; $$ LANGUAGE plpgsql;\nSET lock_timeout = '5s';\n${alter}`)).toEqual([]);
      // The backfill window is exempt (its updates take no lock that matters), the rest of the file is not
      expect(statementsWithoutTimeout(`-- backfill:start\n${alter}\n-- backfill:end`)).toEqual([]);
      expect(statementsWithoutTimeout(`SET lock_timeout = '5s';\n-- backfill:start\nRESET lock_timeout;\n-- backfill:end\n${alter}`)).toEqual([alter]);
      const sql = migration();
      expect(statementsWithoutTimeout(sql)).toEqual([]);
      expect(sql.indexOf("SET lock_timeout = '5s';")).toBeLessThan(sql.indexOf('CREATE TABLE "discover_clock"'));
      expect(sql.lastIndexOf('RESET lock_timeout;')).toBeGreaterThan(sql.indexOf('DROP COLUMN "check_requested_at"'));
      // The same migration with a reset and a statement on one line is caught
      const sneaky = sql.replace('ALTER TABLE "discover_holds" ADD COLUMN', 'RESET lock_timeout; ALTER TABLE "discover_holds" ADD COLUMN');
      expect(sneaky).not.toBe(sql);
      expect(statementsWithoutTimeout(sneaky).length).toBeGreaterThan(0);
      // The two deployed migrations were not touched
      expect(readFileSync(join(process.cwd(), 'prisma/migrations/20261215220000_discover_check_requested_at/migration.sql'), 'utf8')).toContain('ADD COLUMN "check_requested_at"');
    });

    /** A page a, its copy b and the copy c of b, all listed, then Universe holds a: all three are "needs changes". */
    const chain = async () => {
      const a = await artifact(sara);
      await listed(a, sara);
      const b = await copyOf(omar, a);
      await listed(b, omar);
      const c = await copyOf(sara, b, [a, b]);
      await listed(c, sara);
      const aListing = (await listing(art(a), 2))!;
      await holdListing(aListing.id, 'policy', omar.id, NOW);
      return { a, b, c, aListing };
    };
    const reasonOf = async (key: string, source: string) => (await prisma.discoverHold.findFirst({ where: { kind: 'artifact', key, sourceId: source } }))?.reason ?? null;

    it('3: a copy deleted while Universe changes the reason of the hold on its page passes on the reason the hold has by then', async () => {
      const { a, b, c, aListing } = await chain();
      let changing: Promise<boolean> | null = null;
      await prisma.$transaction(async (tx) => {
        const spied = new Proxy(tx, {
          get(target, key, receiver) {
            if (key !== 'discoverHold') return Reflect.get(target, key, receiver);
            return new Proxy(target.discoverHold, {
              get(model, name) {
                if (name !== 'findMany') return Reflect.get(model, name);
                return async (...args: unknown[]) => {
                  const rows = await (model.findMany as (...a: unknown[]) => Promise<unknown[]>)(...args);
                  if (!changing && rows.length > 0) {
                    // The delete has read the hold (policy); the reason on the page changes and commits; the delete goes on to write
                    changing = holdListing(aListing.id, 'cover_mismatch', omar.id, at(5));
                    changing.catch(() => undefined);
                    await until('the new reason is committed', async () => (await reasonOf(a, a)) === 'cover_mismatch');
                  }
                  return rows;
                };
              },
            });
          },
        });
        await retireDiscoverOf(spied, art(b), at(3000));
      });
      expect(await changing).toBe(true);
      // The row the deleted copy left is the one the page has now, and so is what its own copy shows
      expect(await reasonOf(b, a)).toBe('cover_mismatch');
      expect(await listing(art(c), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'cover_mismatch' });
    });

    it('3: the reason changed after the copy was deleted reaches the row it left, and what hangs on it', async () => {
      const { a, b, c, aListing } = await chain();
      await prisma.$transaction((tx) => retireDiscoverOf(tx, art(b), at(3000)));
      expect(await reasonOf(b, a)).toBe('policy');
      await holdListing(aListing.id, 'does_not_load', omar.id, at(3001));
      expect(await reasonOf(a, a)).toBe('does_not_load');
      expect(await reasonOf(b, a)).toBe('does_not_load');
      expect(await listing(art(c), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'does_not_load' });
      // A hold that was released is not brought back by it: its rows stay released
      await releaseHold(aListing.id, omar.id, at(3002));
      expect(await prisma.discoverHold.count({ where: { sourceId: a, releasedAt: null } })).toBe(0);
    });

    it('4: an answer to a check is refused when a hold on a page the item was copied from was put on and released while the answer was being given', async () => {
      const original = await artifact(sara);
      await listed(original, sara);
      const copy = await copyOf(omar, original);
      await setArtifactDiscover(copy, viewer(omar), { on: true }, ctx());
      await publishArtifact(copy, viewer(omar), { version: 2 }, ctx());
      const asked = (await listing(art(copy), 2))!;
      expect(asked.state).toBe('checking');
      const originalListing = (await listing(art(original), 2))!;
      const through = real();
      let wrapped = false;
      let interleaved = false;
      let holding: Promise<boolean> | null = null;
      let releasing: Promise<boolean> | null = null;
      const interleave = async () => {
        interleaved = true;
        // The answer has the copy's lock and has looked at it. The hold is put on and committed; what it reaches (the copy) waits for the answer
        holding = holdListing(originalListing.id, 'policy', omar.id, at(10));
        holding.catch(() => undefined);
        await until('the hold is committed', async () => (await prisma.discoverHold.count({ where: { sourceId: original } })) > 0);
        // Then it is released and that is committed too
        releasing = releaseHold(originalListing.id, omar.id, at(11));
        releasing.catch(() => undefined);
        await until('the release is committed', async () => (await prisma.discoverHold.count({ where: { sourceId: original, releasedAt: { not: null } } })) > 0);
      };
      const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, options?: unknown) => {
        if (wrapped || typeof fn !== 'function') return through(fn, options);
        wrapped = true;
        return through(
          (tx: Record<string, unknown>) =>
            (fn as (client: unknown) => Promise<unknown>)(
              new Proxy(tx, {
                get(target, key, receiver) {
                  if (key !== 'discoverListing') return Reflect.get(target, key, receiver);
                  return new Proxy(target.discoverListing as { findUnique: unknown }, {
                    get(model, name) {
                      if (name !== 'findUnique') return Reflect.get(model, name);
                      return async (...args: unknown[]) => {
                        if (!interleaved) await interleave();
                        return (model.findUnique as (...a: unknown[]) => Promise<unknown>)(...args);
                      };
                    },
                  });
                },
              }),
            ),
          options,
        );
      }) as never);
      let outcome: Awaited<ReturnType<typeof acceptCheckResult>>;
      try {
        outcome = await acceptCheckResult({ listingId: asked.id, epoch: asked.epoch, outcome: passes() }, answerTime(asked));
      } finally {
        spy.mockRestore();
      }
      expect(interleaved).toBe(true);
      expect(outcome).toEqual({ accepted: false, why: 'stale' });
      // What the hold and its release had to do to the copy is done once the answer has gone
      expect(await holding).toBe(true);
      expect(await releasing).toBe(true);
      expect(await listing(art(copy), 2)).toMatchObject({ state: 'checking' });
      expect((await listing(art(copy), 2))!.epoch).toBeGreaterThan(asked.epoch);
      expect(await inNewFor(art(copy))).toHaveLength(0);
      // The question it is asked now can be answered, and that answer stands
      const again = (await listing(art(copy), 2))!;
      expect(await acceptCheckResult({ listingId: again.id, epoch: again.epoch, outcome: passes() }, answerTime(again))).toMatchObject({ accepted: true, state: 'on_discover' });
    });

    it('5: a check asked at the very millisecond of a release is told apart from the one the release starts, by the release clock and not by the time', async () => {
      const original = await artifact(sara);
      await listed(original, sara);
      const copy = await copyOf(omar, original);
      await listed(copy, omar);
      const approved = (await listing(art(copy), 2))!;
      const tick = await clock();
      expect(approved.askedGen).toBe(tick);
      // A release that came after the approval, stamped with the same millisecond as the approval itself: older by the clock only
      await prisma.discoverHold.create({ data: { kind: 'artifact', key: original, sourceId: original, reason: 'policy', releasedAt: approved.listedAt, releasedGen: tick + 1 } });
      await reconcileMissing(500, at(3000));
      expect(await listing(art(copy), 2)).toMatchObject({ state: 'checking', epoch: approved.epoch + 1, askedGen: tick + 1 });
      // A release the approval had already seen, at the same tick, is not newer than it, whatever the dates say
      const other = await artifact(sara);
      await listed(other, sara);
      const second = await copyOf(omar, other);
      await listed(second, omar);
      const seen = (await listing(art(second), 2))!;
      await prisma.discoverHold.create({ data: { kind: 'artifact', key: other, sourceId: other, reason: 'policy', releasedAt: new Date(seen.listedAt!.getTime() + 60_000), releasedGen: seen.askedGen! } });
      await reconcileMissing(500, at(3001));
      expect(await listing(art(second), 2)).toMatchObject({ state: 'on_discover', epoch: seen.epoch });
    });

    it('5: the check a release starts carries the release itself and is not asked again by it, even when it is due at the very moment of the release', async () => {
      const original = await artifact(sara);
      await listed(original, sara);
      const copy = await copyOf(omar, original);
      await listed(copy, omar);
      const originalListing = (await listing(art(original), 2))!;
      const before = await clock();
      await holdListing(originalListing.id, 'policy', omar.id, at(10));
      expect(await stateOf(art(copy), 2)).toBe('needs_changes');
      expect(await clock()).toBe(before);
      expect(await releaseHold(originalListing.id, omar.id, at(11))).toBe(true);
      // One tick for the release, and the rows it released say so
      expect(await clock()).toBe(before + 1);
      const rows = await prisma.discoverHold.findMany({ where: { sourceId: original } });
      expect(rows.map((row) => row.releasedGen)).toEqual([before + 1]);
      const started = (await listing(art(copy), 2))!;
      expect(started).toMatchObject({ state: 'checking', askedGen: before + 1 });
      // It is due after the wait its epoch has (a version that keeps coming back waits), counted from the release
      expect(started.checkQueuedAt!.getTime()).toBe(rows[0].releasedAt!.getTime() + 60_000);
      await reconcileMissing(500, at(12));
      expect(await listing(art(copy), 2)).toMatchObject({ state: 'checking', epoch: started.epoch, askedGen: before + 1 });
      // And a second release is a second tick
      const next = (await listing(art(original), 2))!;
      await holdListing(next.id, 'policy', omar.id, at(13));
      await releaseHold(next.id, omar.id, at(14));
      expect(await clock()).toBe(before + 2);
    });

    it('3: a change of the reason of a hold and the delete of another copy, taking the rows of the same source from different directions, do not deadlock', async () => {
      // The page a has the highest id, so the row a deleted copy b left under it ((b, a)) sorts BEFORE the page's own row ((a, a))
      const [first, second, third] = [await artifact(sara), await artifact(sara), await artifact(sara)].sort();
      const [b, d, a] = [first, second, third];
      for (const copy of [b, d]) await prisma.artifact.update({ where: { id: copy }, data: { copiedFromId: a, copyAncestors: [a] } });
      for (const id of [a, b, d]) await listed(id, sara);
      const aListing = (await listing(art(a), 2))!;
      await holdListing(aListing.id, 'policy', omar.id, NOW);
      await prisma.$transaction((tx) => retireDiscoverOf(tx, art(b), at(3000)));
      expect(await reasonOf(b, a)).toBe('policy');
      // The reason changes; the page's own row is written, and now another copy is deleted: its statement takes the rows of a for share, in order
      const through = real();
      let wrapped = false;
      let retiring: Promise<unknown> | null = null;
      const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, options?: unknown) => {
        if (wrapped || typeof fn !== 'function') return through(fn, options);
        wrapped = true;
        return through(
          (tx: Record<string, unknown>) =>
            (fn as (client: unknown) => Promise<unknown>)(
              new Proxy(tx, {
                get(target, key, receiver) {
                  if (key !== 'discoverHold') return Reflect.get(target, key, receiver);
                  return new Proxy(target.discoverHold as { upsert: unknown }, {
                    get(model, name) {
                      if (name !== 'upsert') return Reflect.get(model, name);
                      return async (...args: unknown[]) => {
                        const answer = await (model.upsert as (...a: unknown[]) => Promise<unknown>)(...args);
                        if (!retiring) {
                          const writerPid = await pidOf(target as never);
                          let retirementPid = 0;
                          let pidKnown!: () => void;
                          const known = new Promise<void>((resolve) => (pidKnown = resolve));
                          retiring = prisma.$transaction(async (other) => {
                            retirementPid = await pidOf(other);
                            pidKnown();
                            await retireDiscoverOf(other as never, art(d), at(3001));
                          });
                          (retiring as Promise<unknown>).catch(() => undefined);
                          // A transaction that fails (even before its callback runs) fails the wait at once
                          await readyUnlessFailed(known, retiring as Promise<unknown>);
                          // The delete is waiting for rows of a that THIS step holds: the database says so, by who blocks whom
                          await until('the delete is blocked by this step', () => isBlockedBy(retirementPid, writerPid));
                        }
                        return answer;
                      };
                    },
                  });
                },
              }),
            ),
          options,
        );
      }) as never);
      let changed: PromiseSettledResult<unknown>;
      try {
        changed = (await Promise.allSettled([holdListing(aListing.id, 'cover_mismatch', omar.id, at(3001))]))[0];
      } finally {
        spy.mockRestore();
      }
      const retirement = retiring as unknown as Promise<unknown> | null;
      expect(retirement).not.toBeNull();
      const deleted = (await Promise.allSettled([retirement as Promise<unknown>]))[0];
      expect([changed.status, deleted.status]).toEqual(['fulfilled', 'fulfilled']);
      // Every row of the source has the reason it has now, the one the delete wrote too
      expect(await Promise.all([a, b, d].map((key) => reasonOf(key, a)))).toEqual(['cover_mismatch', 'cover_mismatch', 'cover_mismatch']);
    });

    it('1: when two holds with different reasons reach an item, the reason of the lowest source is the one shown, whatever order the database returns them in', async () => {
      // The rows are keyed by the pages the item descends from (k1 < k2) but their sources go the other way (s1 < s2): the row the database
      // finds first (k1) belongs to the HIGHER source
      const [k1, k2] = [randomUUID(), randomUUID()].sort();
      const [s1, s2] = [randomUUID(), randomUUID()].sort();
      try {
        await prisma.discoverHold.create({ data: { kind: 'artifact', key: k1, sourceId: s2, reason: 'cover_mismatch' } });
        await prisma.discoverHold.create({ data: { kind: 'artifact', key: k2, sourceId: s1, reason: 'policy' } });
        const id = await artifact(sara);
        await prisma.artifact.update({ where: { id }, data: { copiedFromId: k1, copyAncestors: [k1, k2] } });
        await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
        await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
        expect(await listing(art(id), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });
      } finally {
        // Those two rows belong to no page the suite knows, so nothing else would remove them
        await prisma.discoverHold.deleteMany({ where: { OR: [{ key: { in: [k1, k2] } }, { sourceId: { in: [s1, s2] } }] } });
      }
      expect(await prisma.discoverHold.count({ where: { OR: [{ key: { in: [k1, k2] } }, { sourceId: { in: [s1, s2] } }] } })).toBe(0);
    });

    it('4: a backend counts as waiting only for the backend that holds what it waits for', async () => {
      // A third transaction really waits on a row a fourth holds. Two more that touch nothing in common are NOT reported as blocked: the
      // old rule ("someone is waiting on a row lock") would have called them waiting too.
      const key = randomUUID();
      const source = randomUUID();
      await prisma.discoverHold.create({ data: { kind: 'artifact', key, sourceId: source, reason: 'policy' } });
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => (finish = resolve));
      const pids: Record<string, number> = {};
      const all: Array<Promise<unknown>> = [];
      const open = (name: string, run?: (tx: { $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown> }) => Promise<unknown>) => {
        let ready!: () => void;
        const signal = new Promise<void>((resolve) => (ready = resolve));
        const done = prisma.$transaction(async (tx) => {
          pids[name] = await pidOf(tx);
          if (run) await run(tx);
          ready();
          await finished;
        });
        done.catch(() => undefined);
        // Every transaction is written down when it starts, so whatever fails afterwards still ends it
        all.push(done);
        // `up` fails as soon as the transaction does (it cannot start, or its first statement fails), and nobody has to be awaiting it for that to be handled
        const up = readyUnlessFailed(signal, done);
        up.catch(() => undefined);
        return { up, done };
      };
      try {
        const holder = open('holder', (tx) => tx.$queryRaw`SELECT 1 FROM discover_holds WHERE kind = 'artifact' AND key = ${key} AND source_id = ${source} FOR UPDATE`);
        await holder.up;
        const waiter = open('waiter', (tx) => tx.$queryRaw`SELECT 1 FROM discover_holds WHERE kind = 'artifact' AND key = ${key} AND source_id = ${source} FOR SHARE`);
        // Its FOR SHARE cannot finish while the holder has the row, so `up` is not waited for: it is raced against the poll, and a failure of the waiter ends the wait at once
        const waiting = until('the third transaction waits for the fourth', () => (pids.waiter && pids.holder ? isBlockedBy(pids.waiter, pids.holder) : Promise.resolve(false)));
        waiting.catch(() => undefined);
        await Promise.race([waiting, waiter.up]);
        const one = open('one');
        const two = open('two');
        await Promise.all([one.up, two.up]);
        expect(new Set(Object.values(pids)).size).toBe(4);
        // The waiting is reported for the pair that has it, in that direction only
        expect(await isBlockedBy(pids.waiter, pids.holder)).toBe(true);
        expect(await isBlockedBy(pids.holder, pids.waiter)).toBe(false);
        // Nobody else is called blocked, while a third one really waits
        expect(await isBlockedBy(pids.one, pids.two)).toBe(false);
        expect(await isBlockedBy(pids.two, pids.one)).toBe(false);
        expect(await isBlockedBy(pids.one, pids.holder)).toBe(false);
        expect(await isBlockedBy(pids.two, pids.waiter)).toBe(false);
      } finally {
        finish();
        await Promise.allSettled(all);
        await prisma.discoverHold.deleteMany({ where: { sourceId: source } });
      }
    });

    it('3: a question asked again for a version that could not be verified belongs to a release that committed while it was being asked', async () => {
      const original = await artifact(sara);
      await listed(original, sara);
      const copy = await copyOf(omar, original);
      await setArtifactDiscover(copy, viewer(omar), { on: true }, ctx());
      await publishArtifact(copy, viewer(omar), { version: 2 }, ctx());
      const asked = (await listing(art(copy), 2))!;
      expect(await acceptCheckResult({ listingId: asked.id, epoch: asked.epoch, outcome: { kind: 'cant_verify', reason: 'check_unavailable' } }, answerTime(asked))).toMatchObject({ accepted: true, state: 'cant_verify' });
      const stuck = (await listing(art(copy), 2))!;
      const originalListing = (await listing(art(original), 2))!;
      const through = real();
      let wrapped = false;
      let interleaved = false;
      let holding: Promise<boolean> | null = null;
      let releasing: Promise<boolean> | null = null;
      const interleave = async () => {
        interleaved = true;
        // The step has read the clock and has not read the item yet: a hold on the page is put on and released, and both are committed
        holding = holdListing(originalListing.id, 'policy', omar.id, at(10));
        holding.catch(() => undefined);
        await until('the hold is committed', async () => (await prisma.discoverHold.count({ where: { sourceId: original } })) > 0);
        releasing = releaseHold(originalListing.id, omar.id, at(11));
        releasing.catch(() => undefined);
        await until('the release is committed', async () => (await prisma.discoverHold.count({ where: { sourceId: original, releasedAt: { not: null } } })) > 0);
      };
      const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, options?: unknown) => {
        if (wrapped || typeof fn !== 'function') return through(fn, options);
        wrapped = true;
        return through(
          (tx: Record<string, unknown>) =>
            (fn as (client: unknown) => Promise<unknown>)(
              new Proxy(tx, {
                get(target, key, receiver) {
                  if (key !== 'discoverItem') return Reflect.get(target, key, receiver);
                  return new Proxy(target.discoverItem as { findUnique: unknown }, {
                    get(model, name) {
                      if (name !== 'findUnique') return Reflect.get(model, name);
                      return async (...args: unknown[]) => {
                        if (!interleaved) await interleave();
                        return (model.findUnique as (...a: unknown[]) => Promise<unknown>)(...args);
                      };
                    },
                  });
                },
              }),
            ),
          options,
        );
      }) as never);
      let again: boolean;
      try {
        again = await recheckListing(stuck.id, at(3000));
      } finally {
        spy.mockRestore();
      }
      expect(interleaved).toBe(true);
      expect(again).toBe(true);
      expect(await holding).toBe(true);
      expect(await releasing).toBe(true);
      // The question carries the release it can see, so that release (and the sweep) does not ask it a second time
      const now = await clock();
      expect(await listing(art(copy), 2)).toMatchObject({ state: 'checking', epoch: stuck.epoch + 1, askedGen: now });
      await reconcileMissing(500, at(3001));
      expect(await listing(art(copy), 2)).toMatchObject({ state: 'checking', epoch: stuck.epoch + 1, askedGen: now });
    });

    /** The recheck (and the release below) is run with `hook` called once, the first time the step calls `model.method` on its transaction. */
    const interleaving = (model: string, method: string, hook: (raw: Record<string, unknown>) => Promise<void>) => {
      const through = real();
      let wrapped = false;
      let done = false;
      return jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, options?: unknown) => {
        if (wrapped || typeof fn !== 'function') return through(fn, options);
        wrapped = true;
        return through(
          (tx: Record<string, unknown>) =>
            (fn as (client: unknown) => Promise<unknown>)(
              new Proxy(tx, {
                get(target, key, receiver) {
                  if (key !== model) return Reflect.get(target, key, receiver);
                  return new Proxy(target[model] as Record<string, unknown>, {
                    get(delegate, name) {
                      if (name !== method) return Reflect.get(delegate, name);
                      return async (...args: unknown[]) => {
                        if (!done) {
                          done = true;
                          await hook(target);
                        }
                        return (delegate[method] as (...a: unknown[]) => Promise<unknown>)(...args);
                      };
                    },
                  });
                },
              }),
            ),
          options,
        );
      }) as never);
    };

    it('1: a question asked again is not asked when a hold on the page it was copied from came on after the step first looked: the item is held, and nothing is recorded as asked', async () => {
      const original = await artifact(sara);
      await listed(original, sara);
      const copy = await copyOf(omar, original);
      await setArtifactDiscover(copy, viewer(omar), { on: true }, ctx());
      await publishArtifact(copy, viewer(omar), { version: 2 }, ctx());
      const asked = (await listing(art(copy), 2))!;
      expect(await acceptCheckResult({ listingId: asked.id, epoch: asked.epoch, outcome: { kind: 'cant_verify', reason: 'check_unavailable' } }, answerTime(asked))).toMatchObject({ accepted: true, state: 'cant_verify' });
      const stuck = (await listing(art(copy), 2))!;
      const originalListing = (await listing(art(original), 2))!;
      let holding: Promise<boolean> | null = null;
      const asking = () => prisma.discoverEvent.count({ where: { itemId: stuck.itemId, kind: 'listing', data: { path: ['to'], equals: 'checking' } } });
      const before = await asking();
      // After the step has read the listing (it cannot be verified) and before it reads what reaches the item: the page is held, and that commits
      const spy = interleaving('discoverItem', 'findUniqueOrThrow', async () => {
        holding = holdListing(originalListing.id, 'policy', omar.id, at(10));
        holding.catch(() => undefined);
        await until('the hold is committed', async () => (await prisma.discoverHold.count({ where: { sourceId: original, releasedAt: null } })) > 0);
      });
      let again: boolean;
      try {
        again = await recheckListing(stuck.id, at(3000));
      } finally {
        spy.mockRestore();
      }
      expect(again).toBe(false);
      expect(await holding).toBe(true);
      expect(await listing(art(copy), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });
      // Nothing says "checking" in the log for this question
      expect(await asking()).toBe(before);
    });

    it('2: the second release of the same orphan hold, from another copy, releases nothing: the clock does not move and no second release is logged', async () => {
      const original = await artifact(sara);
      await listed(original, sara);
      const first = await copyOf(omar, original);
      await listed(first, omar);
      const second = await copyOf(sara, original);
      await listed(second, sara);
      await holdListing((await listing(art(original), 2))!.id, 'policy', omar.id, NOW);
      // The page is gone and left its hold behind: only a release from one of its copies can lift it. The suite writes down what it deletes first
      await remember();
      expect(seenSources.has(original)).toBe(true);
      expect(seenItems.has((await listing(art(original), 2))!.itemId)).toBe(true);
      await prisma.$transaction(async (tx) => {
        await retireDiscoverOf(tx, art(original), at(1));
        await tx.discoverListing.deleteMany({ where: { item: { artifactId: original } } });
        await tx.discoverItem.deleteMany({ where: { artifactId: original } });
        await tx.artifact.delete({ where: { id: original } });
      });
      const firstListing = (await listing(art(first), 2))!;
      const secondListing = (await listing(art(second), 2))!;
      expect([firstListing.state, secondListing.state]).toEqual(['needs_changes', 'needs_changes']);
      const before = await clock();
      let releasing: Promise<boolean> | null = null;
      // The second release has read the live rows and is about to take them; the first release, from the other copy, runs and commits
      const through = real();
      let wrapped = false;
      const spy2 = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, options?: unknown) => {
        if (wrapped || typeof fn !== 'function') return through(fn, options);
        wrapped = true;
        let done = false;
        return through(
          (tx: Record<string, unknown>) =>
            (fn as (client: unknown) => Promise<unknown>)(
              new Proxy(tx, {
                get(target, key, receiver) {
                  if (key !== '$queryRaw') return Reflect.get(target, key, receiver);
                  return async (...args: unknown[]) => {
                    if (!done && String((args[0] as TemplateStringsArray | undefined)?.join?.(' ')).includes('FOR UPDATE')) {
                      done = true;
                      releasing = releaseHold(firstListing.id, omar.id, at(3001));
                      (releasing as Promise<boolean>).catch(() => undefined);
                      await until('the first release is committed', async () => (await prisma.discoverHold.count({ where: { key: original, releasedAt: { not: null } } })) > 0);
                    }
                    return (Reflect.get(target, key, receiver) as (...a: unknown[]) => Promise<unknown>).apply(target, args);
                  };
                },
              }),
            ),
          options,
        );
      }) as never);
      let secondOutcome: boolean;
      try {
        secondOutcome = await releaseHold(secondListing.id, omar.id, at(3002));
      } finally {
        spy2.mockRestore();
      }
      expect(secondOutcome).toBe(false);
      expect(await releasing).toBe(true);
      // One release, one tick, one line in the log
      expect(await clock()).toBe(before + 1);
      const releases = (itemId: string) => prisma.discoverEvent.count({ where: { itemId, kind: 'hold', data: { path: ['released'], equals: true } } });
      expect(await releases(firstListing.itemId)).toBe(1);
      expect(await releases(secondListing.itemId)).toBe(0);
      expect(await prisma.discoverHold.count({ where: { key: original, releasedAt: null } })).toBe(0);
      // What the release reached is a new question for both copies
      expect(await Promise.all([first, second].map((one) => stateOf(art(one), 2)))).toEqual(['checking', 'checking']);
    });

    describe('the release of a hold (CodeRabbit on #1104, eighth pass, inline findings 1 and 2)', () => {
      const deletePage = async (id: string) => {
        await remember();
        await prisma.$transaction(async (tx) => {
          await retireDiscoverOf(tx, art(id), at(1));
          await tx.discoverListing.deleteMany({ where: { item: { artifactId: id } } });
          await tx.discoverItem.deleteMany({ where: { artifactId: id } });
          await tx.artifact.delete({ where: { id } });
        });
      };
      /**
       * Runs `hook` once, when a release is about to take the rows of the holds it decided on (the first statement of the step that takes hold rows for update), and writes down
       * the sources of every such statement of the first two transactions it starts (the release and, when it starts again, its second attempt).
       */
      const beforeTaking = (hook: () => Promise<void>, taken: unknown[] = []) => {
        const through = real();
        let started = 0;
        let inHook = false;
        let done = false;
        return jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, options?: unknown) => {
          if (typeof fn !== 'function' || inHook || started >= 2) return through(fn, options);
          started += 1;
          return through(
            (tx: Record<string, unknown>) =>
              (fn as (client: unknown) => Promise<unknown>)(
                new Proxy(tx, {
                  get(target, key, receiver) {
                    if (key !== '$queryRaw') return Reflect.get(target, key, receiver);
                    return async (...args: unknown[]) => {
                      const text = String((args[0] as TemplateStringsArray | undefined)?.join?.(' '));
                      if (text.includes('discover_holds') && text.includes('FOR UPDATE')) {
                        taken.push(args[1]);
                        if (!done) {
                          done = true;
                          inHook = true;
                          try {
                            await hook();
                          } finally {
                            inHook = false;
                          }
                        }
                      }
                      return (Reflect.get(target, key, receiver) as (...a: unknown[]) => Promise<unknown>).apply(target, args);
                    };
                  },
                }),
              ),
            options,
          );
        }) as never);
      };

      it('1: a page that is deleted while the release is about to take its rows is not left out: the step starts again with its hold taken, the clock moves once, and nothing it held stays on', async () => {
        const original = await artifact(sara);
        await listed(original, sara);
        const middle = await copyOf(sara, original);
        await listed(middle, sara);
        const last = await copyOf(omar, middle, [original, middle]);
        await listed(last, omar);
        await holdListing((await listing(art(original), 2))!.id, 'policy', omar.id, at(10));
        await holdListing((await listing(art(middle), 2))!.id, 'cover_mismatch', omar.id, at(11));
        await deletePage(original);
        const heldLast = (await listing(art(last), 2))!;
        expect(heldLast.state).toBe('needs_changes');
        const before = await clock();
        // The release has seen that the page `original` is gone and `middle` is not; `middle` is deleted before it takes the rows
        const taken: unknown[] = [];
        const spy = beforeTaking(() => deletePage(middle), taken);
        let released: boolean;
        try {
          released = await releaseHold(heldLast.id, omar.id, at(20));
        } finally {
          spy.mockRestore();
        }
        expect(released).toBe(true);
        // The step started again with the page it had not taken: the second statement that takes hold rows has both pages' holds, the first only one of them
        expect(taken).toHaveLength(2);
        expect(taken[0]).toContain(original);
        expect(taken[0]).not.toContain(middle);
        expect(taken[1]).toEqual(expect.arrayContaining([original, middle]));
        // Both pages are gone and both holds are lifted; the answer, the tick and the log are about what was released
        expect(await prisma.discoverHold.count({ where: { sourceId: { in: [original, middle] }, releasedAt: null } })).toBe(0);
        expect(await clock()).toBe(before + 1);
        expect(await stateOf(art(last), 2)).toBe('checking');
        expect(await prisma.discoverEvent.count({ where: { itemId: heldLast.itemId, kind: 'hold', data: { path: ['released'], equals: true } } })).toBe(1);
      });

      it('2: a release that releases nothing answers "not released" even when the look for what the hold reached fails; one that released something raises that failure, and asking again finishes the job', async () => {
        const id = await artifact(sara);
        await listed(id, sara);
        const onIt = (await listing(art(id), 2))!;
        const through = real();
        let calls = 0;
        const failing = () => {
          calls = 0;
          return jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, options?: unknown) => {
            calls += 1;
            // The first is the release itself, the second the look for what the hold reached
            if (calls === 2) return Promise.reject(new Error('the look failed'));
            return through(fn, options);
          }) as never);
        };
        const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        let spy = failing();
        try {
          expect(await releaseHold(onIt.id, omar.id, at(20))).toBe(false);
        } finally {
          spy.mockRestore();
        }
        await holdListing(onIt.id, 'policy', omar.id, at(21));
        spy = failing();
        try {
          await expect(releaseHold(onIt.id, omar.id, at(22))).rejects.toThrow('the look failed');
        } finally {
          spy.mockRestore();
          errors.mockRestore();
        }
        // The release itself had committed: asking again says nothing is held now, and the question it started stands
        expect(await releaseHold(onIt.id, omar.id, at(23))).toBe(false);
        expect(await stateOf(art(id), 2)).toBe('checking');
      });
    });

    describe('an older Orbit ends and restores a publication without telling Discover (CodeRabbit architecture finding 7)', () => {
      // What Orbit 0.5.7 writes, word for word, with no call to Discover
      const oldUnpublish = (id: string) => prisma.$executeRaw`UPDATE artifacts SET published_version = NULL, published_title = NULL, published_at = NULL, follows_latest = false WHERE id = ${id}`;
      const oldPublish = (id: string, version: number, title: string) => prisma.$executeRaw`UPDATE artifacts SET published_version = ${version}, published_title = ${title}, published_at = now(), follows_latest = false WHERE id = ${id}`;
      const oldScope = (id: string, scope: string) => prisma.$executeRaw`UPDATE artifacts SET open_scope = ${scope}, updated_at = now() WHERE id = ${id}`;
      const approved = async () => {
        const id = await artifact(sara);
        await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
        await publishAndList(id, sara, 2);
        expect(await inNewFor(art(id))).toHaveLength(1);
        const page = await prisma.artifact.findUniqueOrThrow({ where: { id } });
        return { id, title: page.publishedTitle ?? page.title, scope: page.openScope };
      };
      /** The approval from before is not shown, its question cannot be answered, and it is asked again and can be approved again. */
      const askedAgain = async (id: string) => {
        expect(await inNewFor(art(id))).toHaveLength(0);
        const before = (await listing(art(id), 2))!;
        expect(await acceptCheckResult({ listingId: before.id, epoch: before.epoch, outcome: passes() }, ANSWER_TIME)).toEqual({ accepted: false, why: 'stale' });
        await reconcileMissing(500, at(3000));
        expect(await listing(art(id), 2)).toMatchObject({ state: 'checking', epoch: before.epoch + 1 });
        expect(await inNewFor(art(id))).toHaveLength(0);
        expect(await answer(art(id), 2)).toMatchObject({ accepted: true });
        expect(await inNewFor(art(id))).toHaveLength(1);
      };

      it('unpublish and publish the same version with the same title', async () => {
        const { id, title } = await approved();
        await oldUnpublish(id);
        await oldPublish(id, 2, title);
        await askedAgain(id);
      });

      it('narrowed to a chat and back, and to its maker only and back', async () => {
        const { id, scope } = await approved();
        await oldScope(id, 'chat');
        await oldScope(id, scope);
        await askedAgain(id);
        await oldScope(id, 'me');
        await oldScope(id, scope);
        await askedAgain(id);
      });

      it('a listing that is held and goes through an end nobody saw stays as it is: its counter moves, and the log gets no line', async () => {
        const { id, title } = await approved();
        const listed = (await listing(art(id), 2))!;
        expect(await holdListing(listed.id, 'policy', omar.id, at(10))).toBe(true);
        const held = (await listing(art(id), 2))!;
        expect(held).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });
        const lines = () => prisma.discoverEvent.count({ where: { itemId: held.itemId, kind: 'listing' } });
        const before = await lines();
        await oldUnpublish(id);
        await oldPublish(id, 2, title);
        await prisma.$transaction((tx) => reconcileDiscover(tx, art(id), { now: at(3000) }));
        const after = (await listing(art(id), 2))!;
        expect(after).toMatchObject({ state: 'needs_changes', reasonCode: 'policy', epoch: held.epoch });
        expect(after.gateGen).toBeGreaterThan(held.gateGen);
        expect(await lines()).toBe(before);
        // And it still comes back as a question when the hold goes
        expect(await releaseHold(held.id, omar.id, at(3001))).toBe(true);
        expect(await listing(art(id), 2)).toMatchObject({ state: 'checking' });
      });

      it('a listing with the check\'s own needs-changes answer that goes through an end nobody saw stays as it is: same epoch, its counter moves, no line in the log', async () => {
        const id = await artifact(sara);
        await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
        await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
        const asked = (await listing(art(id), 2))!;
        expect(await acceptCheckResult({ listingId: asked.id, epoch: asked.epoch, outcome: { kind: 'needs_changes', reason: 'cover_mismatch' } }, answerTime(asked))).toMatchObject({ accepted: true, state: 'needs_changes' });
        const answered = (await listing(art(id), 2))!;
        expect(answered).toMatchObject({ state: 'needs_changes', reasonCode: 'cover_mismatch', heldReason: 'cover_mismatch' });
        const title = (await prisma.artifact.findUniqueOrThrow({ where: { id } })).publishedTitle!;
        const lines = () => prisma.discoverEvent.count({ where: { itemId: answered.itemId, kind: 'listing' } });
        const before = await lines();
        await oldUnpublish(id);
        await oldPublish(id, 2, title);
        await prisma.$transaction((tx) => reconcileDiscover(tx, art(id), { now: at(3000) }));
        const after = (await listing(art(id), 2))!;
        expect(after).toMatchObject({ state: 'needs_changes', reasonCode: 'cover_mismatch', heldReason: 'cover_mismatch', epoch: answered.epoch });
        expect(after.gateGen).toBeGreaterThan(answered.gateGen);
        expect(await lines()).toBe(before);
      });

      /** What an older Orbit does to end and restore a publication: two statements, no call to Discover. */
      const oldEndAndRestore = async (id: string, title: string) => {
        await oldUnpublish(id);
        await oldPublish(id, 2, title);
      };
      const gateOf = async (id: string) => (await prisma.discoverGate.findUnique({ where: { kind_subjectId: { kind: 'artifact', subjectId: id } } }))?.gen ?? 0;
      /** The queries of the backends that wait for the backend `pid`. */
      const waitingFor = async (pid: number) => (await prisma.$queryRaw<Array<{ query: string }>>`SELECT query FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`).map((row) => row.query);
      /** A question for a page that is published now and is due to be answered: nothing has answered it. */
      const dueQuestion = async () => {
        const id = await artifact(sara);
        await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
        await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
        const asked = (await listing(art(id), 2))!;
        expect(asked).toMatchObject({ state: 'checking' });
        const title = (await prisma.artifact.findUniqueOrThrow({ where: { id } })).publishedTitle!;
        return { id, asked, title };
      };
      /** Runs an older Orbit's end and restore of the page once, while the step holds the publication still: the writer must wait for it. */
      const whileHeld = (id: string, title: string, seen: { writer: Promise<unknown> | null; blocked: boolean }) =>
        interleaving('discoverItem', 'findUniqueOrThrow', async (raw) => {
          const ours = await pidOf(raw as never);
          seen.writer = oldEndAndRestore(id, title);
          seen.writer.catch(() => undefined);
          await until('the older Orbit waits for this step', async () => (await waitingFor(ours)).some((query) => query.includes('UPDATE artifacts')));
          seen.blocked = true;
        });

      it('3: a recheck holds the publication still until it is written: an older Orbit that ends and restores it meanwhile waits, and the question carries the counter it was asked under', async () => {
        const { id, asked, title } = await dueQuestion();
        expect(await acceptCheckResult({ listingId: asked.id, epoch: asked.epoch, outcome: { kind: 'cant_verify', reason: 'check_unavailable' } }, answerTime(asked))).toMatchObject({ accepted: true, state: 'cant_verify' });
        const stuck = (await listing(art(id), 2))!;
        const seen: { writer: Promise<unknown> | null; blocked: boolean } = { writer: null, blocked: false };
        const spy = whileHeld(id, title, seen);
        let again: boolean;
        try {
          again = await recheckListing(stuck.id, at(3000));
        } finally {
          spy.mockRestore();
        }
        expect(seen.blocked).toBe(true);
        expect(again).toBe(true);
        await seen.writer;
        // The question was written before the older Orbit's change, under the counter it read: it is older than the publication now, and the sweep asks it again
        const written = (await listing(art(id), 2))!;
        expect(written).toMatchObject({ state: 'checking', gateGen: stuck.gateGen });
        expect(await gateOf(id)).toBeGreaterThan(written.gateGen);
        await reconcileMissing(500, at(3001));
        expect(await listing(art(id), 2)).toMatchObject({ state: 'checking', epoch: written.epoch + 1, gateGen: await gateOf(id) });
      });

      it('4: an answer holds the publication still until it is written: an older Orbit that ends and restores it meanwhile waits, and the verdict written before it stands', async () => {
        const { id, asked, title } = await dueQuestion();
        const seen: { writer: Promise<unknown> | null; blocked: boolean } = { writer: null, blocked: false };
        const spy = whileHeld(id, title, seen);
        let outcome: Awaited<ReturnType<typeof acceptCheckResult>>;
        try {
          outcome = await acceptCheckResult({ listingId: asked.id, epoch: asked.epoch, outcome: { kind: 'needs_changes', reason: 'cover_mismatch' } }, answerTime(asked));
        } finally {
          spy.mockRestore();
        }
        expect(seen.blocked).toBe(true);
        expect(outcome).toMatchObject({ accepted: true, state: 'needs_changes' });
        await seen.writer;
        expect(await listing(art(id), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'cover_mismatch', heldReason: 'cover_mismatch' });
      });

      it('8: an answer to a question that is open and due, asked before an older Orbit ended and restored the publication, is refused as stale and the restored publication is asked again', async () => {
        const mutations: Array<[string, (id: string, title: string) => Promise<unknown>]> = [
          ['unpublished and published again', (id, title) => oldEndAndRestore(id, title)],
          ['narrowed to a chat and back', async (id) => (await oldScope(id, 'chat'), oldScope(id, 'link'))],
          ['another version, then this one again', async (id, title) => (await oldPublish(id, 3, title), oldPublish(id, 2, title))],
          ['a title changed and put back', async (id, title) => (await oldPublish(id, 2, 'Another name'), oldPublish(id, 2, title))],
        ];
        for (const [, mutate] of mutations) {
          const { id, asked, title } = await dueQuestion();
          await mutate(id, title);
          // Submitted BEFORE any sweep: nothing but the step itself can see the interruption
          expect(await acceptCheckResult({ listingId: asked.id, epoch: asked.epoch, outcome: passes() }, answerTime(asked))).toEqual({ accepted: false, why: 'stale' });
          expect(await inNewFor(art(id))).toHaveLength(0);
          expect(await listing(art(id), 2)).toMatchObject({ state: 'checking', epoch: asked.epoch + 1 });
          expect(await answer(art(id), 2)).toMatchObject({ accepted: true });
          expect(await inNewFor(art(id))).toHaveLength(1);
        }
      });

      it('5: for a maker who is banned from everywhere, an approval that an older Orbit interrupted is not an approval any more, no check is asked until the ban ends, and one that was not interrupted is left alone', async () => {
        const { id } = await approved();
        const control = await approved();
        const interrupted = (await listing(art(id), 2))!;
        const ban = await prisma.ban.create({ data: { userId: sara.id, worldId: null, universeId: null, isActive: true, reason: 'test' } });
        const asking = () => prisma.discoverEvent.count({ where: { itemId: interrupted.itemId, kind: 'listing', data: { path: ['to'], equals: 'checking' } } });
        try {
          const title = (await prisma.artifact.findUniqueOrThrow({ where: { id } })).publishedTitle!;
          const before = await asking();
          await oldEndAndRestore(id, title);
          await reconcileMissing(500, at(3000));
          expect(await listing(art(id), 2)).toMatchObject({ state: 'off', reasonCode: 'unavailable', gateGen: await gateOf(id) });
          expect(await asking()).toBe(before);
          // Not asked of anyone while the ban lasts (the sweep asks again only when it is over)
          await reconcileMissing(500, at(3001));
          expect(await listing(art(id), 2)).toMatchObject({ state: 'off' });
          expect((await listChecking(500, at(3002))).some((one) => one.subjectId === id)).toBe(false);
          // The page that nobody touched stays approved: a ban hides and clears nothing
          expect(await listing(art(control.id), 2)).toMatchObject({ state: 'on_discover' });
        } finally {
          await prisma.ban.delete({ where: { id: ban.id } });
        }
        await reconcileMissing(500, at(3003));
        expect(await listing(art(id), 2)).toMatchObject({ state: 'checking', epoch: interrupted.epoch + 1 });
        expect(await answer(art(id), 2)).toMatchObject({ accepted: true });
        expect(await inNewFor(art(id))).toHaveLength(1);
        expect(await inNewFor(art(control.id))).toHaveLength(1);
      });

      it('5: while the ban lasts, a version that the ban took off starts no check when it is published again; the first step after the ban starts it', async () => {
        const { id } = await approved();
        const interrupted = (await listing(art(id), 2))!;
        const ban = await prisma.ban.create({ data: { userId: sara.id, worldId: null, universeId: null, isActive: true, reason: 'test' } });
        let off: NonNullable<Awaited<ReturnType<typeof listing>>>;
        try {
          await oldEndAndRestore(id, (await prisma.artifact.findUniqueOrThrow({ where: { id } })).publishedTitle!);
          await reconcileMissing(500, at(3000));
          off = (await listing(art(id), 2))!;
          expect(off).toMatchObject({ state: 'off', reasonCode: 'unavailable' });
          // The same version is published again (the step every publish takes): no question is started, its wait does not begin
          await prisma.$transaction((tx) => reconcileDiscover(tx, art(id), { now: at(3001) }));
          expect(await listing(art(id), 2)).toMatchObject({ state: 'off', epoch: off.epoch, checkQueuedAt: null });
        } finally {
          await prisma.ban.delete({ where: { id: ban.id } });
        }
        await reconcileMissing(500, at(3002));
        expect(await listing(art(id), 2)).toMatchObject({ state: 'checking', epoch: interrupted.epoch + 1 });
      });

      it('5: a title that changes while the maker is banned forgets the old verdict even when the listing is off, so the old title coming back is asked again; a title that did not change keeps it', async () => {
        const held = async () => {
          const id = await artifact(sara);
          await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
          await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
          const asked = (await listing(art(id), 2))!;
          expect(await acceptCheckResult({ listingId: asked.id, epoch: asked.epoch, outcome: { kind: 'needs_changes', reason: 'cover_mismatch' } }, answerTime(asked))).toMatchObject({ accepted: true });
          const answered = (await listing(art(id), 2))!;
          expect(answered).toMatchObject({ state: 'needs_changes', heldReason: 'cover_mismatch' });
          return { id, answered, title: (await prisma.artifact.findUniqueOrThrow({ where: { id } })).publishedTitle! };
        };
        // The title changes under the ban and comes back before it ends
        const changed = await held();
        await whileBanned(sara, async () => {
          await prisma.$executeRaw`UPDATE artifacts SET published_title = 'Another title' WHERE id = ${changed.id}`;
          await prisma.$transaction((tx) => reconcileDiscover(tx, art(changed.id), { now: at(3000) }));
          expect(await listing(art(changed.id), 2)).toMatchObject({ state: 'off', reasonCode: 'unavailable', heldReason: null });
          await prisma.$executeRaw`UPDATE artifacts SET published_title = ${changed.title} WHERE id = ${changed.id}`;
          await prisma.$transaction((tx) => reconcileDiscover(tx, art(changed.id), { now: at(3001) }));
          expect(await listing(art(changed.id), 2)).toMatchObject({ state: 'off', heldReason: null });
        });
        await reconcileMissing(500, at(3002));
        expect(await listing(art(changed.id), 2)).toMatchObject({ state: 'checking', epoch: changed.answered.epoch + 1, heldReason: null });
        // The listing is off already (the page was unpublished, and its verdict was kept for its return) when the title changes under the ban
        const away = await held();
        await oldUnpublish(away.id);
        await prisma.$transaction((tx) => reconcileDiscover(tx, art(away.id), { now: at(3005) }));
        expect(await listing(art(away.id), 2)).toMatchObject({ state: 'off', heldReason: 'cover_mismatch' });
        await whileBanned(sara, async () => {
          await oldPublish(away.id, 2, 'Another title');
          await prisma.$transaction((tx) => reconcileDiscover(tx, art(away.id), { now: at(3006) }));
          expect(await listing(art(away.id), 2)).toMatchObject({ state: 'off', heldReason: null });
          await oldPublish(away.id, 2, away.title);
        });
        await reconcileMissing(500, at(3007));
        expect(await listing(art(away.id), 2)).toMatchObject({ state: 'checking', epoch: away.answered.epoch + 1 });
        // The title did not change: the verdict is the page's still
        const same = await held();
        await whileBanned(sara, async () => {
          await prisma.$transaction((tx) => reconcileDiscover(tx, art(same.id), { now: at(3003) }));
        });
        await reconcileMissing(500, at(3004));
        expect(await listing(art(same.id), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'cover_mismatch', heldReason: 'cover_mismatch', epoch: same.answered.epoch });
      });

      it('5: the sweep clears the verdict of an off listing whose page was renamed during the ban, without asking anything; a page whose title did not change keeps its verdict', async () => {
        const held = async () => {
          const id = await artifact(sara);
          await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
          await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
          const asked = (await listing(art(id), 2))!;
          expect(await acceptCheckResult({ listingId: asked.id, epoch: asked.epoch, outcome: { kind: 'needs_changes', reason: 'cover_mismatch' } }, answerTime(asked))).toMatchObject({ accepted: true });
          return { id, asked, title: (await prisma.artifact.findUniqueOrThrow({ where: { id } })).publishedTitle! };
        };
        const renamed = await held();
        const same = await held();
        // Both go off with their verdict kept (the page was unpublished and published again by an older Orbit, nothing reconciled in between)
        for (const one of [renamed, same]) {
          await oldUnpublish(one.id);
          await prisma.$transaction((tx) => reconcileDiscover(tx, art(one.id), { now: at(3100) }));
          expect(await listing(art(one.id), 2)).toMatchObject({ state: 'off', heldReason: 'cover_mismatch' });
        }
        await whileBanned(sara, async () => {
          await oldPublish(renamed.id, 2, 'Renamed during the ban');
          await oldPublish(same.id, 2, same.title);
          // Only the sweep runs (no write path of this Orbit touched either page)
          await reconcileMissing(500, at(3101));
          expect(await listing(art(renamed.id), 2)).toMatchObject({ state: 'off', heldReason: null });
          expect(await listing(art(same.id), 2)).toMatchObject({ state: 'off', heldReason: 'cover_mismatch' });
          // The old title comes back before the ban ends: the old verdict does not come back with it
          await oldPublish(renamed.id, 2, renamed.title);
          await reconcileMissing(500, at(3102));
          expect(await listing(art(renamed.id), 2)).toMatchObject({ state: 'off', heldReason: null });
        });
        await reconcileMissing(500, at(3103));
        expect(await listing(art(renamed.id), 2)).toMatchObject({ state: 'checking', epoch: renamed.asked.epoch + 1 });
        expect(await listing(art(same.id), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'cover_mismatch' });
      });

      it('5: a hold that Universe puts on a banned maker\'s interrupted approval before the sweep has seen it is applied: the listing is held as "needs changes", not taken off for the ban', async () => {
        const { id } = await approved();
        const interrupted = (await listing(art(id), 2))!;
        const ban = await prisma.ban.create({ data: { userId: sara.id, worldId: null, universeId: null, isActive: true, reason: 'test' } });
        try {
          await oldEndAndRestore(id, (await prisma.artifact.findUniqueOrThrow({ where: { id } })).publishedTitle!);
          await holdListing(interrupted.id, 'policy', omar.id, at(3000));
          expect(await listing(art(id), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });
        } finally {
          await prisma.ban.delete({ where: { id: ban.id } });
        }
        await releaseHold(interrupted.id, omar.id, at(3001));
      });

      it('5: a hold that is placed and released on the original while the maker is banned does not start the replacement check at the release: its wait starts when the ban is over', async () => {
        const { id } = await approved();
        const first = (await listing(art(id), 2))!;
        const ban = await prisma.ban.create({ data: { userId: sara.id, worldId: null, universeId: null, isActive: true, reason: 'test' } });
        try {
          await holdListing(first.id, 'policy', omar.id, at(3000));
          expect(await listing(art(id), 2)).toMatchObject({ state: 'needs_changes', reasonCode: 'policy' });
          await releaseHold(first.id, omar.id, at(3001));
          // Not asked at the release (its wait would have started there, with nobody able to see it): off, no due time
          expect(await listing(art(id), 2)).toMatchObject({ state: 'off', reasonCode: 'unavailable', checkQueuedAt: null });
        } finally {
          await prisma.ban.delete({ where: { id: ban.id } });
        }
        await reconcileMissing(500, at(3002));
        expect(await listing(art(id), 2)).toMatchObject({ state: 'checking', epoch: first.epoch + 2 });
      });

      it('5: a version with no listing yet gets none while its maker is banned, and a release that finds an approval stale asks nothing during the ban; both are made by the first sweep after it', async () => {
        const original = await artifact(sara);
        await listed(original, sara);
        const copy = await copyOf(omar, original);
        await listed(copy, omar);
        const approvedCopy = (await listing(art(copy), 2))!;
        let bannedFresh = '';
        // The setup of the banned page is inside the ban's own clean-up: a setup that fails does not leave Omar banned for the tests after it
        await whileBanned(omar, async () => {
          bannedFresh = await artifact(omar);
          await setArtifactDiscover(bannedFresh, viewer(omar), { on: true }, ctx());
          await publishArtifact(bannedFresh, viewer(omar), { version: 2 }, ctx());
          expect(await listing(art(bannedFresh), 2)).toBeFalsy();
          // A hold on the original that was released after the copy was approved, and has not reached the copy yet
          const tick = Number((await prisma.discoverClock.findUniqueOrThrow({ where: { id: 'release' } })).value);
          await prisma.discoverHold.create({ data: { kind: 'artifact', key: original, sourceId: original, reason: 'policy', releasedAt: new Date(), releasedGen: tick + 1 } });
          await reconcileMissing(500, at(3000));
          expect(await listing(art(copy), 2)).toMatchObject({ state: 'off', reasonCode: 'unavailable', checkQueuedAt: null });
        });
        await reconcileMissing(500, at(3001));
        expect(await listing(art(bannedFresh), 2)).toMatchObject({ state: 'checking', epoch: 1 });
        expect(await listing(art(copy), 2)).toMatchObject({ state: 'checking', epoch: approvedCopy.epoch + 1 });
        await prisma.discoverHold.deleteMany({ where: { sourceId: original } });
      });

      it('7: a status read says "not listed" for an approval that a release in its own snapshot has made stale (the release has not reached it yet), and "Checking" for a question asked after the release', async () => {
        const original = await artifact(sara);
        await listed(original, sara);
        const copy = await copyOf(omar, original);
        await listed(copy, omar);
        await oldEndAndRestore(copy, (await prisma.artifact.findUniqueOrThrow({ where: { id: copy } })).publishedTitle!);
        const through = real();
        let reads = 0;
        const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, options?: unknown) => {
          if (options && (options as { isolationLevel?: unknown }).isolationLevel) {
            reads += 1;
            // Universe's hold on the original was placed and released after the repair asked the question; its fan-out to the copy has not run
            if (reads === 2)
              return (async () => {
                const tick = Number((await prisma.discoverClock.findUniqueOrThrow({ where: { id: 'release' } })).value);
                await prisma.discoverHold.create({ data: { kind: 'artifact', key: original, sourceId: original, reason: 'policy', releasedAt: new Date(), releasedGen: tick + 1 } });
                return through(fn, options);
              })();
          }
          return through(fn, options);
        }) as never);
        try {
          let status: Awaited<ReturnType<typeof discoverStatus>>;
          try {
            status = await discoverStatus(art(copy), at(3000));
          } finally {
            spy.mockRestore();
          }
          expect(reads).toBe(2);
          expect(status).toMatchObject({ on: true, state: 'not_listed', version: 2 });
          // Once nothing moves, the next step asks again, and the status says "Checking" for the question asked after the release
          await reconcileMissing(500, at(3001));
          expect((await discoverStatus(art(copy), at(3002))).state).toBe('checking');
        } finally {
          await prisma.discoverHold.deleteMany({ where: { sourceId: original } });
        }
      });

      it('7: a live hold in the snapshot is said as "needs changes" with its reason even when the publication was ended and restored again since the repair; without the hold it is "not listed"', async () => {
        for (const held of [true, false]) {
          const original = await artifact(sara);
          await listed(original, sara);
          const copy = await copyOf(omar, original);
          await listed(copy, omar);
          const title = (await prisma.artifact.findUniqueOrThrow({ where: { id: copy } })).publishedTitle!;
          await oldEndAndRestore(copy, title);
          const through = real();
          let reads = 0;
          const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, options?: unknown) => {
            if (options && (options as { isolationLevel?: unknown }).isolationLevel) {
              reads += 1;
              if (reads === 2)
                return (async () => {
                  await oldEndAndRestore(copy, title);
                  if (held) await prisma.discoverHold.create({ data: { kind: 'artifact', key: original, sourceId: original, reason: 'policy' } });
                  return through(fn, options);
                })();
            }
            return through(fn, options);
          }) as never);
          try {
            let status: Awaited<ReturnType<typeof discoverStatus>>;
            try {
              status = await discoverStatus(art(copy), at(3000));
            } finally {
              spy.mockRestore();
            }
            expect(reads).toBe(2);
            if (held) expect(status).toMatchObject({ on: true, state: 'needs_changes', version: 2, reason: expect.objectContaining({ code: 'policy' }) });
            else expect(status).toMatchObject({ on: true, state: 'not_listed', version: 2, reason: null });
          } finally {
            await prisma.discoverHold.deleteMany({ where: { sourceId: original } });
          }
        }
      });

      it('8: a page that an older Orbit deletes leaves the same lines in the log as a delete by 0.5.8, and a delete by 0.5.8 writes each line once', async () => {
        const sql = readFileSync(join(process.cwd(), 'prisma/migrations/20261216140000_discover_retirement_events/migration.sql'), 'utf8');
        expect(statementsWithoutTimeout(sql)).toEqual([]);
        // The items trigger is created before the listings one: a step that writes an item and then a listing while the migration runs meets them in the order it takes its own locks
        expect(sql.indexOf('CREATE TRIGGER "discover_items_log_retirement"')).toBeGreaterThan(-1);
        expect(sql.indexOf('CREATE TRIGGER "discover_items_log_retirement"')).toBeLessThan(sql.indexOf('CREATE TRIGGER "discover_listings_log_retirement"'));
        const made = async () => {
          const id = await artifact(sara);
          await setArtifactDiscover(id, viewer(sara), { on: true }, ctx());
          await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
          const item = await prisma.discoverItem.findFirstOrThrow({ where: { artifactId: id } });
          const asked = (await listing(art(id), 2))!;
          expect(asked.state).toBe('checking');
          return { id, item, asked };
        };
        const lines = async (itemId: string) => {
          const events = await prisma.discoverEvent.findMany({ where: { itemId }, orderBy: { createdAt: 'asc' } });
          return {
            off: events.filter((event) => event.kind === 'listing' && (event.data as { to?: string }).to === 'off'),
            deleted: events.filter((event) => event.kind === 'setting' && (event.data as { deleted?: boolean }).deleted === true),
          };
        };
        // An older Orbit: the page is deleted by a statement that knows nothing about Discover (the item and its listings cascade away)
        const older = await made();
        // Tracked BEFORE the raw delete (afterwards the item is gone and nothing can find it), so the suite's clean-up removes the lines the delete writes
        await remember();
        expect(seenItems.has(older.item.id)).toBe(true);
        await prisma.$executeRaw`DELETE FROM artifacts WHERE id = ${older.id}`;
        expect(await prisma.discoverListing.count({ where: { itemId: older.item.id } })).toBe(0);
        const fromOlder = await lines(older.item.id);
        expect(fromOlder.off).toHaveLength(1);
        expect(fromOlder.off[0]).toMatchObject({ listingId: older.asked.id, data: { version: 2, epoch: older.asked.epoch, from: 'checking', to: 'off', reason: 'unavailable' } });
        expect(fromOlder.deleted).toHaveLength(1);
        // 0.5.8: the step that deletes the page retires the item first; the database adds nothing to it
        const current = await made();
        await deleteArtifact(current.id, viewer(sara), ctx());
        const fromCurrent = await lines(current.item.id);
        expect(fromCurrent.off).toHaveLength(1);
        expect(fromCurrent.off[0]).toMatchObject({ listingId: current.asked.id, data: { from: 'checking', to: 'off', reason: 'unavailable' } });
        expect(fromCurrent.deleted).toHaveLength(1);
        // A listing that was off already says nothing more when it goes
        const quiet = await made();
        await prisma.discoverListing.update({ where: { id: quiet.asked.id }, data: { state: 'off', reasonCode: 'unavailable' } });
        await remember();
        expect(seenItems.has(quiet.item.id)).toBe(true);
        await prisma.$executeRaw`DELETE FROM artifacts WHERE id = ${quiet.id}`;
        expect((await lines(quiet.item.id)).off).toHaveLength(0);
      });

      it('a person made for one test is registered with the suite the moment it exists, so a setup that fails after it still has the person removed', async () => {
        const person = await scratchPerson('registered');
        expect(users).toContain(person.id);
      });

      it('the suite\'s clean-up removes the lines a delete writes while it deletes: the events of an item go AFTER its page and its person', async () => {
        const person = await scratchPerson('lonely');
        const lonely = { id: person.id };
        const id = await artifact(person);
        await setArtifactDiscover(id, viewer(person), { on: true }, ctx());
        await publishArtifact(id, viewer(person), { version: 2 }, ctx());
        const item = await prisma.discoverItem.findFirstOrThrow({ where: { artifactId: id } });
        // The same sets the suite keeps, here only for this page and person
        await removeRows({ users: [lonely.id], items: new Set([item.id]), sources: new Set([id]) });
        expect(await prisma.artifact.count({ where: { id } })).toBe(0);
        // The delete wrote an "off" line and a "setting deleted" line; none is left behind
        expect(await prisma.discoverEvent.count({ where: { itemId: item.id } })).toBe(0);
      });

      it('a setup that fails inside a ban does not leave the person banned for the tests after it', async () => {
        await expect(
          whileBanned(omar, async () => {
            await artifact(omar);
            throw new Error('the setup failed');
          }),
        ).rejects.toThrow('the setup failed');
        expect(await prisma.ban.count({ where: { userId: omar.id, isActive: true } })).toBe(0);
      });

      it('a wait for a signal from a transaction fails at once when the transaction fails first (it cannot start), or ends without giving the signal', async () => {
        const soon = <T,>(wait: Promise<T>) => Promise.race([wait.then(() => 'ready', (error) => (error as Error).message), new Promise<string>((resolve) => setTimeout(() => resolve('timed out'), 1000))]);
        expect(await soon(readyUnlessFailed(new Promise<void>(() => undefined), Promise.reject(new Error('the transaction could not start'))))).toBe('the transaction could not start');
        expect(await soon(readyUnlessFailed(new Promise<void>(() => undefined), Promise.resolve()))).toBe('The transaction ended without saying it was ready');
        expect(await soon(readyUnlessFailed(Promise.resolve(), new Promise<void>(() => undefined)))).toBe('ready');
        expect(await soon(readyUnlessFailed(Promise.reject(new Error('the signal itself failed')), new Promise<void>(() => undefined)))).toBe('the signal itself failed');
      });

      it('6: a status read that repaired the item says "not listed" when the listing it reads next belongs to a publication that has changed again', async () => {
        const { id, title } = await approved();
        await oldEndAndRestore(id, title);
        const through = real();
        let reads = 0;
        const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, options?: unknown) => {
          // The status reads in a snapshot of its own (a repeatable-read transaction): the second of them is the one after the repair
          if (options && (options as { isolationLevel?: unknown }).isolationLevel) {
            reads += 1;
            if (reads === 2)
              return (async () => {
                await oldEndAndRestore(id, title);
                return through(fn, options);
              })();
          }
          return through(fn, options);
        }) as never);
        let status: Awaited<ReturnType<typeof discoverStatus>>;
        try {
          status = await discoverStatus(art(id), at(3000));
        } finally {
          spy.mockRestore();
        }
        expect(reads).toBe(2);
        expect(status).toMatchObject({ on: true, state: 'not_listed', version: 2 });
        // Once nothing moves, the read repairs and says what the listing says
        expect((await discoverStatus(art(id), at(3001))).state).toBe('checking');
      });

      it('7: a status read says the hold of its own last snapshot: a hold that lands after the repair makes the copy "needs changes", not "Checking" for a check nobody will be asked', async () => {
        const original = await artifact(sara);
        await listed(original, sara);
        const copy = await copyOf(omar, original);
        await listed(copy, omar);
        await oldEndAndRestore(copy, (await prisma.artifact.findUniqueOrThrow({ where: { id: copy } })).publishedTitle!);
        const through = real();
        let reads = 0;
        const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, options?: unknown) => {
          // The status reads in a snapshot of its own: the second is the one after the repair, and Universe's hold on the original lands just before it (its fan-out to the copy has not run)
          if (options && (options as { isolationLevel?: unknown }).isolationLevel) {
            reads += 1;
            if (reads === 2)
              return (async () => {
                await prisma.discoverHold.create({ data: { kind: 'artifact', key: original, sourceId: original, reason: 'policy' } });
                return through(fn, options);
              })();
          }
          return through(fn, options);
        }) as never);
        try {
          let status: Awaited<ReturnType<typeof discoverStatus>>;
          try {
            status = await discoverStatus(art(copy), at(3000));
          } finally {
            spy.mockRestore();
          }
          expect(reads).toBe(2);
          // The repair asked a question (the stored listing says so), and the hold in the same snapshot holds it
          expect(await listing(art(copy), 2)).toMatchObject({ state: 'checking' });
          expect(status).toMatchObject({ on: true, state: 'needs_changes', version: 2, reason: expect.objectContaining({ code: 'policy' }) });
          expect((await listChecking(500, at(3001))).some((one) => one.subjectId === copy)).toBe(false);
        } finally {
          await prisma.discoverHold.deleteMany({ where: { sourceId: original } });
        }
      });

      it('7: a status read whose last snapshot has a live hold says "needs changes" with the hold\'s reason for a version with no listing AND for one with an old listing that is off; with no hold and no listing it says "not listed" and no reason', async () => {
        // `earlier`: version 3 was published (and listed) before, then another version took its place, so its listing is off when an older Orbit publishes it again
        for (const { withHold, earlier } of [{ withHold: true, earlier: false }, { withHold: false, earlier: false }, { withHold: true, earlier: true }]) {
          const original = await artifact(sara);
          await listed(original, sara);
          const copy = await copyOf(omar, original);
          await listed(copy, omar);
          const title = (await prisma.artifact.findUniqueOrThrow({ where: { id: copy } })).publishedTitle!;
          if (earlier) {
            await publishArtifact(copy, viewer(omar), { version: 3 }, ctx(at(2990)));
            await publishArtifact(copy, viewer(omar), { version: 2 }, ctx(at(2991)));
            expect(await listing(art(copy), 3)).toMatchObject({ state: 'off' });
          }
          await oldEndAndRestore(copy, title);
          const through = real();
          let reads = 0;
          const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, options?: unknown) => {
            // The status reads in a snapshot of its own: the second is the one after the repair. Just before it an older Orbit publishes another version (it makes no listing), and Universe's hold on the original lands
            if (options && (options as { isolationLevel?: unknown }).isolationLevel) {
              reads += 1;
              if (reads === 2)
                return (async () => {
                  await oldPublish(copy, 3, title);
                  if (withHold) await prisma.discoverHold.create({ data: { kind: 'artifact', key: original, sourceId: original, reason: 'policy' } });
                  return through(fn, options);
                })();
            }
            return through(fn, options);
          }) as never);
          try {
            let status: Awaited<ReturnType<typeof discoverStatus>>;
            try {
              status = await discoverStatus(art(copy), at(3000));
            } finally {
              spy.mockRestore();
            }
            expect(reads).toBe(2);
            if (earlier) expect(await listing(art(copy), 3)).toMatchObject({ state: 'off' });
            else expect(await listing(art(copy), 3)).toBeFalsy();
            if (withHold) expect(status).toMatchObject({ on: true, state: 'needs_changes', version: 3, reason: expect.objectContaining({ code: 'policy' }) });
            else expect(status).toMatchObject({ on: true, state: 'not_listed', version: 3, reason: null });
          } finally {
            await prisma.discoverHold.deleteMany({ where: { sourceId: original } });
          }
        }
      });

      it('7: an answer for a template and a Brick delete take the Brick\'s row and the template\'s row in the same order, so they never wait for each other in a circle', async () => {
        const brick = await createBrick({ ownerId: sara.id, name: 'Lock Order Brick', description: 'Keeps recipes', characterTextureId: 'brick-red', chatInstructions: 'Keep my lock recipes.', hello: 'Hi' });
        try {
          const template = await share(brick.id, sara);
          await setTemplateDiscover(brick.id, sara.id, { on: true });
          const asked = (await listing(tpl(template), 1))!;
          let finish!: () => void;
          const finished = new Promise<void>((resolve) => (finish = resolve));
          let up!: (pid: number) => void;
          const started = new Promise<number>((resolve) => (up = resolve));
          // A Brick's delete, in the order its code takes the rows: the Brick, then (a moment later) the template it shared
          const deleting = prisma.$transaction(async (tx) => {
            await tx.$executeRaw`UPDATE bots SET deleted_at = now(), gone_at = now(), enabled_before_delete = enabled, enabled = false WHERE id = ${brick.id}`;
            up(await pidOf(tx));
            await finished;
            await tx.$executeRaw`UPDATE brick_templates SET picked_at = NULL WHERE id = ${template}`;
          });
          deleting.catch(() => undefined);
          started.catch(() => undefined);
          // Whatever fails below, the delete is let go and settled before the fixture is deleted
          let answering: Promise<unknown> | null = null;
          try {
            const deleter = await readyUnlessFailed(started, deleting);
            answering = acceptCheckResult({ listingId: asked.id, epoch: asked.epoch, outcome: passes() }, later(10));
            answering.catch(() => undefined);
            // The answer waits for the Brick's row, holding nothing the delete needs
            await until('the answer waits for the delete', async () => (await waitingFor(deleter)).some((query) => query.includes('FOR SHARE')));
          } finally {
            finish();
            await Promise.allSettled(answering ? [deleting, answering] : [deleting]);
          }
          const settled = await Promise.allSettled([deleting, answering as Promise<unknown>]);
          expect(settled.map((one) => one.status)).toEqual(['fulfilled', 'fulfilled']);
          expect((settled[1] as PromiseFulfilledResult<unknown>).value).toEqual({ accepted: false, why: 'stale' });
        } finally {
          await dropBricks({ where: { id: brick.id } });
        }
      });

      it('another version published and then this one again, and a title changed and put back', async () => {
        const { id, title } = await approved();
        await oldPublish(id, 3, title);
        await oldPublish(id, 2, title);
        await askedAgain(id);
        await oldPublish(id, 2, 'Another name');
        await oldPublish(id, 2, title);
        await askedAgain(id);
      });

      it('a template stopped and shared again with the same content, moved away from everyone and back, and its Brick deleted and restored', async () => {
        const brick = await createBrick({ ownerId: sara.id, name: 'Gate Brick', description: 'Keeps recipes', characterTextureId: 'brick-red', chatInstructions: 'Keep my recipes.', hello: 'Hi' });
        try {
          const template = await share(brick.id, sara);
          await setTemplateDiscover(brick.id, sara.id, { on: true });
          expect(await answer(tpl(template), 1)).toMatchObject({ accepted: true });
          const shown = async () => (await inNew()).some((one) => one.subjectId === template);
          const again = async () => {
            expect(await shown()).toBe(false);
            const before = (await listing(tpl(template), 1))!;
            expect(await acceptCheckResult({ listingId: before.id, epoch: before.epoch, outcome: passes() })).toEqual({ accepted: false, why: 'stale' });
            await reconcileMissing(500, later(1));
            expect(await listing(tpl(template), 1)).toMatchObject({ state: 'checking', epoch: before.epoch + 1 });
            expect(await answer(tpl(template), 1)).toMatchObject({ accepted: true });
            expect(await shown()).toBe(true);
          };
          expect(await shown()).toBe(true);
          await prisma.$executeRaw`UPDATE brick_templates SET stopped_at = now() WHERE id = ${template}`;
          await prisma.$executeRaw`UPDATE brick_templates SET stopped_at = NULL WHERE id = ${template}`;
          await again();
          await prisma.$executeRaw`UPDATE brick_templates SET audience = 'link' WHERE id = ${template}`;
          await prisma.$executeRaw`UPDATE brick_templates SET audience = 'everyone' WHERE id = ${template}`;
          await again();
          await prisma.$executeRaw`UPDATE bots SET deleted_at = now(), gone_at = now(), enabled_before_delete = enabled, enabled = false WHERE id = ${brick.id}`;
          await prisma.$executeRaw`UPDATE bots SET deleted_at = NULL, gone_at = NULL, enabled = COALESCE(enabled_before_delete, enabled), enabled_before_delete = NULL WHERE id = ${brick.id}`;
          await again();
        } finally {
          await dropBricks({ where: { id: brick.id } });
        }
      });

      it('writes that end nothing change nothing: the new code publishing the same version again, a page widened from link to public, an edit that is not published', async () => {
        const { id, title } = await approved();
        const before = (await listing(art(id), 2))!;
        const gates = () => prisma.discoverGate.count({ where: { kind: 'artifact', subjectId: id } });
        expect(await gates()).toBe(0);
        // The new code publishing the same version again (only published_at moves), and link to public and back
        await publishArtifact(id, viewer(sara), { version: 2 }, ctx());
        await prisma.artifact.update({ where: { id }, data: { openScope: 'public' } });
        await prisma.artifact.update({ where: { id }, data: { openScope: 'link' } });
        // An edit that is not published: a new latest version and a new title
        await prisma.artifact.update({ where: { id }, data: { title: 'A draft title', latestVersion: 4 } });
        expect(await gates()).toBe(0);
        expect(await listing(art(id), 2)).toMatchObject({ state: 'on_discover', epoch: before.epoch, gateGen: before.gateGen });
        expect(await inNewFor(art(id))).toHaveLength(1);
        // A page that was never published and is narrowed and widened moves nothing either
        const other = await artifact(sara);
        await oldScope(other, 'chat');
        await oldScope(other, 'link');
        expect(await prisma.discoverGate.count({ where: { kind: 'artifact', subjectId: other } })).toBe(0);
        expect(title).toBeTruthy();
      });

      it('an interruption that commits between the step reading the counter and reading the page is never stamped as seen', async () => {
        const { id, title } = await approved();
        const before = (await listing(art(id), 2))!;
        const spy = interleaving('discoverItem', 'findUnique', async () => {
          // After the counter was read and before the page is: the whole interruption commits
          await oldUnpublish(id);
          await oldPublish(id, 2, title);
        });
        try {
          await prisma.$transaction((tx) => reconcileDiscover(tx, art(id), { now: at(3000) }));
        } finally {
          spy.mockRestore();
        }
        // That step saw the page as it was before the interruption (the counter it read is the old one): the listing still carries the old counter
        expect(await listing(art(id), 2)).toMatchObject({ state: 'on_discover', gateGen: before.gateGen });
        // The next one sees the new counter and asks again
        await prisma.$transaction((tx) => reconcileDiscover(tx, art(id), { now: at(3001) }));
        expect(await listing(art(id), 2)).toMatchObject({ state: 'checking', epoch: before.epoch + 1 });
      });

      it('the migration: the lock limit covers it, the triggers carry their WHEN clauses, and an update that ends nothing never calls the function', async () => {
        const sql = readFileSync(join(process.cwd(), 'prisma/migrations/20261216110000_discover_gates/migration.sql'), 'utf8');
        expect(statementsWithoutTimeout(sql)).toEqual([]);
        expect(sql.indexOf("SET lock_timeout = '5s';")).toBeLessThan(sql.indexOf('CREATE TABLE "discover_gates"'));
        expect(sql.lastIndexOf('RESET lock_timeout;')).toBeGreaterThan(sql.indexOf('ADD COLUMN "gate_gen"'));
        // The guard on the cold copies has the same limit
        expect(statementsWithoutTimeout(readFileSync(join(process.cwd(), 'prisma/migrations/20261216120000_cold_hold_guard/migration.sql'), 'utf8'))).toEqual([]);
        const triggers = await prisma.$queryRaw<Array<{ tgname: string; def: string }>>`SELECT tgname, pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgname IN ('artifacts_discover_gate', 'brick_templates_discover_gate', 'bots_discover_gate') ORDER BY tgname`;
        expect(triggers.map((one) => one.tgname)).toEqual(['artifacts_discover_gate', 'bots_discover_gate', 'brick_templates_discover_gate']);
        for (const one of triggers) {
          expect(one.def).toContain('FOR EACH ROW WHEN');
          expect(one.def).toContain('AFTER UPDATE OF');
        }
        // Writes of a page that is not published, and writes that end nothing, call nothing: no gate row appears
        const quiet = await artifact(sara);
        await prisma.$executeRaw`UPDATE artifacts SET open_scope = open_scope, title = 'Another title' WHERE id = ${quiet}`;
        await prisma.$executeRaw`UPDATE artifacts SET published_version = 2, published_title = 'Quest board' WHERE id = ${quiet}`;
        await prisma.$executeRaw`UPDATE artifacts SET open_scope = 'public' WHERE id = ${quiet}`;
        expect(await prisma.discoverGate.count({ where: { subjectId: quiet } })).toBe(0);
      });
    });
  });
});

const call = (method: string, url: string, body?: unknown) =>
  new NextRequest(`http://localhost${url}`, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

/**
 * The statements of a migration that create or alter something (outside the backfill) while no `SET lock_timeout` of 5s is in force. The SQL is
 * read as statements, cut at every `;` (the function bodies between `$$` are not cut: they are one statement), whatever the lines look like: a
 * `RESET lock_timeout; ALTER TABLE ...` on one line is two statements, and the ALTER is found. Read in order: a RESET ends the limit until the next SET.
 * Each statement found is returned as written, with its `;`.
 */
/** The dollar-quote delimiter that starts at `at` (`$$` or `$tag$`), read whole, or null when there is none. */
function openingTag(sql: string, at: number): string | null {
  // A tag follows the rules of an identifier without the `$`: letters (every non-ASCII character counts as one), digits and `_`, not starting with a digit
  const found = /\$(?:[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*)?\$/y;
  found.lastIndex = at;
  return found.exec(sql)?.[0] ?? null;
}
function statementsWithoutTimeout(sql: string): string[] {
  const from = sql.indexOf('-- backfill:start');
  const to = sql.indexOf('-- backfill:end');
  // Comments (block and line) and dollar-quoted bodies are blanked (every offset stays where it was): a `;` in a comment or inside a function body ends nothing. Quoted text ('...' and "...") is kept as it is (the `'5s'` of a
  // SET is read from it) with the characters that mean something outside it (`;`, `-`, `/`, `*`, `$`) made harmless.
  // ONE pass reads all of it, because what a marker means depends on where it stands: `/*` inside a line comment is text (the line comment ends at the newline), `--` inside a block comment is text, `$$` inside a string is text,
  // and so is anything inside a function body. PostgreSQL nests block comments: `/* a /* b */ c */` is ONE comment, so the depth is counted (a lazy pattern would end it at the first `*/` and show what follows).
  // Known limits: no backslash escapes (E'...'), no `U&"..."`; none of the migrations uses them.
  const blank = (text: string) => text.replace(/[^\n]/g, ' ');
  const harmless = (text: string) => text.replace(/[;\-/*$]/g, '_');
  let masked = '';
  for (let at = 0, depth = 0; at < sql.length; ) {
    if (depth > 0) {
      if (sql.startsWith('/*', at)) {
        depth += 1;
        masked += '  ';
        at += 2;
      } else if (sql.startsWith('*/', at)) {
        depth -= 1;
        masked += '  ';
        at += 2;
      } else {
        masked += blank(sql[at]);
        at += 1;
      }
    } else if (sql.startsWith('/*', at)) {
      depth = 1;
      masked += '  ';
      at += 2;
    } else if (sql.startsWith('--', at)) {
      const end = sql.indexOf('\n', at);
      const stop = end === -1 ? sql.length : end;
      masked += blank(sql.slice(at, stop));
      at = stop;
    } else if (sql[at] === "'" || sql[at] === '"') {
      // A quoted string or identifier ends at its closing quote; a doubled quote inside is a quote
      const quote = sql[at];
      let stop = at + 1;
      while (stop < sql.length) {
        if (sql[stop] === quote && sql[stop + 1] === quote) stop += 2;
        else if (sql[stop] === quote) break;
        else stop += 1;
      }
      stop = Math.min(stop + 1, sql.length);
      masked += harmless(sql.slice(at, stop));
      at = stop;
    } else if (sql[at] === '$' && openingTag(sql, at) !== null && !/[A-Za-z0-9_$\u0080-\uFFFF]/.test(sql[at - 1] ?? ' ')) {
      // A dollar-quoted body ($$ ... $$, $fn$ ... $fn$) ends at the same tag; the whole delimiter is read, whatever its length (PostgreSQL keeps 63 characters of a tag name, and a slice of the text would cut the closing `$` off)
      const tag = openingTag(sql, at)!;
      const end = sql.indexOf(tag, at + tag.length);
      const stop = end === -1 ? sql.length : end + tag.length;
      masked += blank(sql.slice(at, stop));
      at = stop;
    } else {
      masked += sql[at];
      at += 1;
    }
  }
  let on = false;
  const found: string[] = [];
  for (let start = 0; start < masked.length; ) {
    const end = masked.indexOf(';', start);
    const stop = end === -1 ? masked.length : end + 1;
    const raw = masked.slice(start, stop);
    const text = raw.trim();
    const at = start + (raw.length - raw.trimStart().length);
    start = stop;
    if (!text) continue;
    const lead = text.replace(/\s+/g, ' ');
    if (/^SET\s+(?:LOCAL\s+|SESSION\s+)?lock_timeout\b/i.test(lead)) on = /^SET\s+(?:LOCAL\s+|SESSION\s+)?lock_timeout\s*(?:=|TO)\s*'?5s'?\s*;$/i.test(lead);
    else if (/^RESET\s+(?:lock_timeout|ALL)\s*;$/i.test(lead)) on = false;
    else if (/^(?:ALTER TABLE|CREATE (?:UNIQUE )?INDEX|CREATE TABLE|CREATE TRIGGER|DROP TRIGGER)\b/i.test(lead)) {
      const inBackfill = from !== -1 && to !== -1 && at > from && at < to;
      if (!on && !inBackfill) found.push(text);
    }
  }
  return found;
}

/** A person made for one test only. It is registered with the suite BEFORE anything else can fail, so the suite's clean-up removes it even when the test's own setup throws. */
async function scratchPerson(name: string): Promise<Person> {
  const made = await prisma.user.create({ data: { uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, name } });
  users.push(made.id);
  return { id: made.id, uuid: made.uuid, email: made.email! };
}

/** Sara shares her Brick as a template, as the maker does: read the look, then share what was read. Returns the template's id. */
async function share(botId: string, owner: Person, choices: Partial<ShareChoices> = {}): Promise<string> {
  const full: ShareChoices = { leaveOutLook: false, optionalNeeds: [], examples: {}, routines: [], audience: 'everyone', ...choices };
  const looked = await lookAtTemplate(botId, owner.id, full);
  if (!looked.ok) throw new Error(looked.error);
  const shared = await shareTemplate(botId, owner.id, { ...full, token: looked.look.token });
  if (!shared.ok) throw new Error(shared.error);
  return (await prisma.brickTemplate.findUniqueOrThrow({ where: { botId } })).id;
}

/**
 * Waits for `ready` (a signal a transaction gives from inside its callback) but fails as soon as the transaction itself fails, or ends without having given it: a transaction that cannot even start never runs its callback, so nothing
 * in the callback can reject the signal, and the test would run into Jest's timeout instead of reporting the database's own error.
 */
function readyUnlessFailed<T>(ready: Promise<T>, transaction: Promise<unknown>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    ready.then(resolve, reject);
    transaction.then(() => reject(new Error('The transaction ended without saying it was ready')), reject);
  });
}

/** The id of the database process a transaction runs in. */
async function pidOf(client: { $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown> }): Promise<number> {
  return Number(((await client.$queryRaw`SELECT pg_backend_pid() AS pid`) as Array<{ pid: number }>)[0].pid);
}

/** Whether the process `waiter` is waiting for a lock that the process `holder` has (the database's own answer, never another backend's). */
async function isBlockedBy(waiter: number, holder: number): Promise<boolean> {
  return Boolean((await prisma.$queryRaw<Array<{ blocked: boolean }>>`SELECT ${holder}::int = ANY(pg_blocking_pids(${waiter}::int)) AS blocked`)[0].blocked);
}
