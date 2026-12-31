import type { Prisma, ShowcaseEntry } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { retryOnDeadlock } from '@/lib/deadlock';
import { COLLECTION_SIZE, MAX_COLLECTIONS, withFaces } from '@/lib/discover-collections';
import { activeAccount, description, GalleryError, id, invalid, signedIn, snapshot, title, unavailable, type Tx, type Viewer } from '@/lib/discover-gallery';
import { entry, key, listed, missing, withStars, type Ref, type Selection } from '@/lib/discover-selection';
import { libraryAccess, shutOut } from '@/lib/library-service';
import { parsePlayUri } from '@/lib/utils';
import { artifactFiles, type ArtifactFiles } from '@/lib/artifact-storage';
import { openShowcaseEntry } from '@/lib/showcase-open';
import { offeredWork, ownWorks, removedPages, type Offered, type Work } from '@/lib/showcase-works';

/**
 * The Showcase (31 Dec): one page per universe, of work its makers offered and an organiser added, with named collections.
 *
 *  - An entry points to the maker's own artifact or Brick template, never to a Library team copy.
 *  - Every entry and collection stores who may see it: "anyone" or "members". An entry never reaches more people than its maker
 *    agreed to, and a collection's choice is made when it is made and never changed.
 *  - An "anyone" entry is shown only while the work is on Discover, at the live version: it is read from the listing every time
 *    (lib/discover-selection listed), so a listing that ends, is held or is removed drops out at once.
 *  - A work that can no longer be shown keeps a nameless placeholder for its maker and the organisers, so they can take it out.
 *  - A members-only entry is any of its maker's own creations at the exact version offered (lib/showcase-works). Only the maker
 *    moves it to a newer one. Who is a member is asked on every read (libraryAccess, the Library's test).
 *  - A public universe's page is for anyone, a private one's for its members. An "anyone" collection of a private universe has its
 *    own public page, which says nothing of the universe.
 *  - A maker offers (in a public universe, member or not); an organiser adds. Until then only the maker and the organisers know of
 *    it. The maker takes it back or out at any time, after leaving too; an organiser says no or takes it out.
 *  - Organisers are the people who may organise the team Library (mayOrganize: the owner, Admins, Editors).
 *  - A universe that changes between public and private closes its Showcase (a database trigger) until an organiser opens it again.
 *  - Nothing a non-member is sent says who is a member: a maker is named exactly as Discover names them.
 */

/** Most works a Showcase holds. A collection holds what a Discover collection holds (COLLECTION_SIZE). */
export const SHOWCASE_SIZE = 500;
/** Most offers that wait for an answer in one Showcase, so a page nobody tends cannot grow without end. */
export const MAX_WAITING = 500;
/** The same hourly limit as switching "On Discover" (lib/discover MAX_SWITCHES_PER_HOUR), counted per person. */
export const MAX_OFFERS_PER_HOUR = 12;
const HOUR_MS = 60 * 60 * 1000;
const OFFER_EVENT = 'showcase_offer';

const ids = z.array(id).max(SHOWCASE_SIZE);
const target = { universeId: id };
const subject = { kind: z.enum(['artifact', 'brick_template']), subjectId: id };
const audience = z.enum(['anyone', 'members']);
const version = z.number().int().positive().max(2147483647);
export type Audience = z.infer<typeof audience>;
const writes = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('open'), ...target }),
  z.strictObject({ action: z.literal('close'), ...target }),
  // One Done in the editor: the words, the order of works and collections, and what was taken out
  z.strictObject({ action: z.literal('save'), ...target, intro: description, entries: ids, removed: ids, collections: ids }),
  z.strictObject({ action: z.literal('createCollection'), ...target, title, intro: description.optional(), audience: audience.optional() }),
  z.strictObject({ action: z.literal('saveCollection'), ...target, collectionId: id, title, intro: description, entries: ids, removed: ids }),
  z.strictObject({ action: z.literal('deleteCollection'), ...target, collectionId: id }),
  // audience: who the screen said will see it, so an offer is never taken for more people than that. version: the one shown
  z.strictObject({ action: z.literal('offer'), ...target, collectionId: id.optional(), ...subject, audience: audience.optional(), version: version.optional() }),
  // The maker moves their members-only entry to their newest version
  z.strictObject({ action: z.literal('update'), ...target, entryId: id }),
  z.strictObject({ action: z.literal('answer'), ...target, entryId: id, collectionId: id.nullable(), add: z.boolean() }),
  z.strictObject({ action: z.literal('takeBack'), ...target, entryId: id }),
  z.strictObject({ action: z.literal('takeOut'), ...target, entryId: id }),
]);
const reads = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('get'), universeId: id.optional(), roomUrl: z.string().max(2000).optional() }),
  z.strictObject({ action: z.literal('candidates'), ...target, collectionId: id.optional() }),
  z.strictObject({ action: z.literal('openEntry'), ...target, entryId: id }),
  // The person's own work in Showcases they can no longer see, to take it out
  z.strictObject({ action: z.literal('left') }),
]);
const requestSchema = z.union([reads, writes]);
type Write = z.infer<typeof writes>;

function full(): never { throw new GalleryError('full'); }
function changed(): never { throw new GalleryError('changed'); }

async function viewerId(tx: Tx, viewer: Viewer): Promise<string | null> {
  const { signedIn: isSignedIn, identifier } = viewer.person;
  if (!isSignedIn || !identifier) return null;
  // As signedIn: an identifier that matches two accounts (one's uuid, another's email) is neither of them
  const matches = await tx.user.findMany({ where: { isGuest: false, OR: [{ uuid: identifier }, { email: identifier }] }, select: { id: true }, take: 2 });
  return matches.length === 1 ? matches[0].id : null;
}

/** The listings of these works that may be shown now, keyed by work. A work whose owner is no longer its maker is left out. */
async function liveWorks(tx: Tx, rows: Pick<ShowcaseEntry, 'kind' | 'subjectId' | 'makerId'>[]) {
  const found = await listed(tx, { refs: rows as Ref[] });
  const byKey = new Map(found.map(item => [key(item), item]));
  const live = new Map<string, Selection>();
  for (const row of rows) {
    const item = byKey.get(key(row as Ref));
    if (item && item.ownerId === row.makerId) live.set(key(item), item);
  }
  return live;
}

/** Who a waiting offer is for. An offer written by part A's Orbit names none: it offered to anyone. */
const askedFor = (row: ShowcaseEntry): Audience => (row.offerAudience as Audience | null) ?? 'anyone';

/**
 * The Showcase as this viewer may see it, or null when there is none for them: a private universe they are not in, or one never
 * opened or closed (which only its organisers hear of, so they can open it).
 */
export async function showcaseView(tx: Tx, universeId: string, viewer: Viewer) {
  const universe = await tx.universe.findUnique({ where: { id: universeId }, select: { id: true, name: true, isPublic: true } });
  if (!universe) return null;
  const userId = await viewerId(tx, viewer);
  const access = userId ? await libraryAccess(universeId, userId, new Date(), tx) : null;
  const member = !!access;
  const organiser = !!access?.organize;
  if (!universe.isPublic && !member) return null;
  const theirs = member ? {} : { audience: 'anyone' };
  const showcase = await tx.showcase.findUnique({
    where: { universeId },
    include: {
      collections: { where: theirs, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }], include: { items: { orderBy: { position: 'asc' } } } },
      entries: { where: theirs, orderBy: [{ position: 'asc' }, { offeredAt: 'asc' }, { id: 'asc' }] },
    },
  });
  const open = !!showcase && !showcase.closedAt;
  if (!open && !organiser) return null;
  // Words only members see are never checked. Organisers see what they wrote and where its check stands; everyone else what passed.
  const pageFor: Audience = universe.isPublic ? 'anyone' : 'members';
  const checking = (seenBy: string, state: string) =>
    organiser && seenBy === 'anyone' && state !== 'passed' ? (state as 'checking' | 'needs_changes' | 'cant_verify') : undefined;
  const collections = (showcase?.collections ?? []).filter(collection => organiser || collection.audience === 'members' || collection.shownTitle !== null);
  const rows = showcase?.entries ?? [];
  // What waits for an answer is for its maker and the organisers only
  const shown = rows.filter(row => row.addedAt || organiser || row.makerId === userId);
  const wanted = (seenBy: Audience) => shown.filter(row => row.audience === seenBy || (row.offer && askedFor(row) === seenBy));
  const live = await liveWorks(tx, wanted('anyone'));
  const own = await ownWorks(tx, wanted('members'));
  const removed = await removedPages(tx, universeId, wanted('members').map(row => row.contentHash));
  // A work that can no longer be shown (it left Discover, or is gone) still holds its place: its maker and the organisers get it
  // without a name, to take it out
  const gone = (row: ShowcaseEntry, seenBy: string) => {
    const mine = row.makerId === userId;
    if (!mine && !organiser) return undefined;
    const item = missing({ kind: (row as Ref).kind, subjectId: row.subjectId, version: 1, epoch: null, listingId: null }, false);
    return { ...item, entryId: row.id, mine, membersOnly: seenBy === 'members' ? true : undefined };
  };
  const work = (row: ShowcaseEntry, seenBy: string) => {
    if (seenBy === 'anyone') {
      const item = live.get(key(row as Ref));
      return item ? { ...entry(item), entryId: row.id, mine: item.ownerId === userId } : gone(row, seenBy);
    }
    const item = own.get(key(row as Ref));
    if (!item || item.version !== row.version || (row.contentHash && removed.has(row.contentHash))) return gone(row, seenBy);
    const mine = item.ownerId === userId;
    const newer = item.latest > item.version;
    // A template can only be opened at its newest version, so an older one is off the page until its maker moves it on
    if (newer && item.kind === 'brick_template' && !mine) return undefined;
    return { ...entry(item), entryId: row.id, mine, membersOnly: true, newerVersion: newer && mine ? item.latest : undefined };
  };
  const added = rows.filter(row => row.addedAt).flatMap(row => work(row, row.audience) ?? []);
  const inShowcase = new Set(added.map(item => item.entryId));
  const waiting = (row: ShowcaseEntry) => {
    const item = work(row, askedFor(row));
    return item ? [{ entryId: row.id, collectionId: row.offerCollectionId, state: row.offer as 'waiting' | 'declined', item }] : [];
  };
  const offers = rows
    .filter(row => row.offer && (member || askedFor(row) === 'anyone'))
    .sort((a, b) => a.offeredAt.getTime() - b.offeredAt.getTime() || a.id.localeCompare(b.id));
  return {
    universeId: universe.id,
    universeName: universe.name,
    // The whole page is for members
    membersOnly: !universe.isPublic,
    open,
    organiser,
    intro: (organiser || pageFor === 'members' ? showcase?.intro : showcase?.shownIntro) ?? '',
    introState: checking(pageFor, showcase?.wordsState ?? 'passed'),
    // While new words wait, whether others still see earlier ones. A collection with neither is on show to organisers only.
    introEarlier: checking(pageFor, showcase?.wordsState ?? 'passed') && showcase?.shownIntro ? true : undefined,
    entries: added,
    collections: collections.map(collection => {
      const written = organiser || collection.audience === 'members';
      return {
        id: collection.id,
        audience: collection.audience as Audience,
        title: written ? collection.title : collection.shownTitle!,
        intro: written ? collection.intro : collection.shownIntro,
        state: checking(collection.audience, collection.wordsState),
        earlier: checking(collection.audience, collection.wordsState) && collection.shownTitle !== null ? true : undefined,
        entryIds: collection.items.map(item => item.entryId).filter(entryId => inShowcase.has(entryId)),
      };
    }),
    mine: userId ? offers.filter(row => row.makerId === userId).flatMap(waiting) : [],
    offered: organiser ? offers.filter(row => row.offer === 'waiting').flatMap(waiting) : [],
  };
}
export type ShowcaseView = NonNullable<Awaited<ReturnType<typeof showcaseView>>>;

/** Pictures beside names and the viewer's stars, added after the view's own read. */
async function dressed(view: ShowcaseView | null, viewer: Viewer): Promise<ShowcaseView | null> {
  if (!view) return null;
  const all = [...view.entries, ...view.mine.map(row => row.item), ...view.offered.map(row => row.item)];
  const [faced] = await withFaces([{ id: 'showcase', ownerName: null, entries: all }]);
  const starred = await prisma.$transaction(tx => withStars(tx, viewer, faced.entries));
  // By the item itself, not its entry: one entry can be on the page for members and waiting, live, for "anyone"
  const byItem = new Map(all.map((item, i) => [item, starred[i]]));
  const again = (item: (typeof view.entries)[number]) => byItem.get(item) ?? item;
  return {
    ...view,
    entries: view.entries.map(again),
    mine: view.mine.map(row => ({ ...row, item: again(row.item) })),
    offered: view.offered.map(row => ({ ...row, item: again(row.item) })),
  };
}

export async function readShowcase(universeId: string, viewer: Viewer) {
  return dressed(await snapshot(tx => showcaseView(tx, universeId, viewer)), viewer);
}

/** The universe of the room a person stands in. The address is only a way to name it: everything read about it is public or checked. */
async function universeOfRoom(roomUrl: string): Promise<string | null> {
  let slug: string;
  try {
    slug = parsePlayUri(roomUrl).universe;
  } catch {
    return null;
  }
  return (await prisma.universe.findUnique({ where: { slug }, select: { id: true } }))?.id ?? null;
}

/**
 * A private universe's "Anyone" collection as anyone sees it: its own words and works, and nothing of the universe. Null when it
 * is not there for them (a public universe's collections are part of its page, which showcaseView reads).
 */
export async function collectionForAnyone(universeId: string, collectionId: string) {
  const found = await snapshot(async tx => {
    const collection = await tx.showcaseCollection.findFirst({
      where: { id: collectionId, universeId, audience: 'anyone', shownTitle: { not: null }, showcase: { closedAt: null, universe: { isPublic: false } } },
      include: { items: { orderBy: { position: 'asc' }, include: { entry: true } } },
    });
    if (!collection) return null;
    const rows = collection.items.map(item => item.entry).filter(row => row.addedAt && row.audience === 'anyone');
    const live = await liveWorks(tx, rows);
    const items = rows.flatMap(row => {
      const item = live.get(key(row as Ref));
      return item ? [{ ...entry(item), entryId: row.id, mine: false }] : [];
    });
    return { title: collection.shownTitle!, intro: collection.shownIntro, items };
  });
  if (!found) return null;
  const [faced] = await withFaces([{ id: collectionId, ownerName: null, entries: found.items }]);
  return { ...found, items: faced.entries };
}

/** Everything a person made that only members could be shown: their pages, documents and pictures, and their shared templates. */
async function creations(tx: Tx, userId: string): Promise<Work[]> {
  const pages = await tx.artifact.findMany({
    where: { ownerId: userId, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
    orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }], take: SHOWCASE_SIZE, select: { id: true },
  });
  const templates = await tx.brickTemplate.findMany({
    where: { makerId: userId, stoppedAt: null, bot: { deletedAt: null } }, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }], select: { id: true },
  });
  const rows = [
    ...pages.map(page => ({ kind: 'artifact', subjectId: page.id, makerId: userId, version: null })),
    ...templates.map(template => ({ kind: 'brick_template', subjectId: template.id, makerId: userId, version: null })),
  ];
  const works = await ownWorks(tx, rows);
  return rows.flatMap(row => works.get(key(row as Ref)) ?? []);
}

async function candidates(viewer: Viewer, universeId: string, collectionId: string | undefined) {
  const { items, total } = await snapshot(async tx => {
    const userId = await signedIn(tx, viewer);
    const view = await showcaseView(tx, universeId, viewer);
    if (!view?.open) unavailable();
    // Who would see it. A members-only collection is in the view of members alone
    const collection = collectionId ? view.collections.find(one => one.id === collectionId) ?? unavailable() : undefined;
    const seenBy: Audience = collection ? collection.audience : view.membersOnly ? 'members' : 'anyone';
    const published = await listed(tx, { maker: userId });
    const onDiscover = new Set(published.map(item => key(item)));
    const rows = await tx.showcaseEntry.findMany({ where: { universeId, makerId: userId }, include: { items: true } });
    // What is already added for anyone goes into a members collection at the version live on Discover, so it is shown so
    const live = new Map(published.map(item => [key(item), item]));
    const followsDiscover = new Set(rows.filter(row => row.addedAt && row.audience === 'anyone').map(row => key(row as Ref)));
    const made = seenBy === 'members'
      ? (await creations(tx, userId)).map(item => (followsDiscover.has(key(item)) && live.get(key(item))) || item)
      : published;
    // Left out: what is already where it would be offered, and what already waits to go there
    const taken = new Set(rows.filter(row => {
      const there = collectionId
        ? row.items.some(item => item.collectionId === collectionId)
        : !!row.addedAt && (seenBy === 'anyone' ? row.audience === 'anyone' : row.audience === 'members' || onDiscover.has(key(row as Ref)));
      // Compared with what offer() would store now: for anyone when a members collection would take the live version
      const stored: Audience = seenBy === 'members' && followsDiscover.has(key(row as Ref)) && live.has(key(row as Ref)) ? 'anyone' : seenBy;
      const asked = row.offer === 'waiting' && row.offerCollectionId === (collectionId ?? null) && askedFor(row) === stored;
      return there || asked;
    }).map(row => key(row as Ref)));
    return {
      items: made.filter(item => !taken.has(key(item))).map(item => ({
        ...entry(item),
        onDiscover: onDiscover.has(key(item)),
        justYou: seenBy === 'members' && (item as Work).justYou ? true : undefined,
      })),
      total: made.length,
    };
  });
  const [faced] = await withFaces([{ id: 'showcase', ownerName: null, entries: items }]);
  return { items: faced.entries, total };
}

/** The person's work in Showcases they can no longer see: they left, or are kept out. It stays until they or an organiser take it out. */
async function leftBehind(viewer: Viewer) {
  return snapshot(async tx => {
    const userId = await signedIn(tx, viewer);
    const rows = await tx.showcaseEntry.findMany({
      where: { makerId: userId }, orderBy: [{ offeredAt: 'desc' }, { id: 'asc' }],
      include: { showcase: { include: { universe: { select: { name: true, isPublic: true } } } } },
    });
    const member = new Map<string, boolean>();
    for (const universeId of new Set(rows.map(row => row.universeId))) {
      member.set(universeId, !!(await libraryAccess(universeId, userId, new Date(), tx)));
    }
    const unseen = rows.filter(row => !member.get(row.universeId) &&
      (!row.showcase.universe.isPublic || row.audience === 'members' || (!!row.offer && askedFor(row) === 'members')));
    const works = await ownWorks(tx, unseen.map(row => ({ ...row, version: null })));
    return {
      left: unseen.flatMap(row => {
        const work = works.get(key(row as Ref));
        return work
          ? [{ universeId: row.universeId, universeName: row.showcase.universe.name, entryId: row.id, kind: work.kind, title: work.title, artifactKind: work.artifactKind }]
          : [];
      }),
    };
  });
}

/**
 * Refuses when a limit is reached. Work that no longer exists (deleted, or handed to someone else) is never shown and nobody can take
 * it out on screen, so its rows are dropped first: they must not fill the Showcase.
 */
async function room(tx: Tx, universeId: string, counted: Prisma.ShowcaseEntryWhereInput, max: number) {
  const where = { ...counted, universeId };
  if ((await tx.showcaseEntry.count({ where })) < max) return;
  await tx.$executeRaw`
    DELETE FROM showcase_entries e WHERE e.universe_id = ${universeId}
      AND NOT EXISTS (SELECT 1 FROM artifacts a WHERE e.kind = 'artifact' AND a.id = e.subject_id AND a.owner_id = e.maker_id)
      AND NOT EXISTS (SELECT 1 FROM brick_templates t WHERE e.kind = 'brick_template' AND t.id = e.subject_id AND t.maker_id = e.maker_id)`;
  if ((await tx.showcaseEntry.count({ where })) >= max) full();
}

/** Puts an entry in the Showcase, and in the collection asked for, and ends its offer. */
async function place(tx: Tx, row: ShowcaseEntry, collectionId: string | null) {
  let position = row.position;
  if (!row.addedAt) {
    await room(tx, row.universeId, { addedAt: { not: null } }, SHOWCASE_SIZE);
    const added = await tx.showcaseEntry.aggregate({ where: { universeId: row.universeId, addedAt: { not: null } }, _max: { position: true } });
    position = (added._max.position ?? -1) + 1;
  }
  // Who sees it from now on is what this offer asked. Work already added only widens, unless the "anyone" one is off Discover
  // (and so seen by nobody) and its maker offered a version to members instead
  const asked = askedFor(row);
  const kept = asked === 'members' && row.addedAt && row.audience === 'anyone' && (await liveWorks(tx, [row])).size > 0;
  const seenBy = kept ? 'anyone' : asked;
  await tx.showcaseEntry.update({
    where: { id: row.id },
    data: {
      addedAt: row.addedAt ?? new Date(), position, offer: null, offerCollectionId: null, offerAudience: null, audience: seenBy,
      // An "anyone" entry follows the live version on Discover
      ...(seenBy === 'anyone' ? { version: null, contentHash: null } : {}),
    },
  });
  if (collectionId) await putInCollection(tx, collectionId, [row.id]);
}

/** Adds these entries to a collection, after what is there. One already there stays where it is. */
async function putInCollection(tx: Tx, collectionId: string, entryIds: string[]) {
  const there = await tx.showcaseCollectionItem.findMany({ where: { collectionId } });
  const known = new Set(there.map(item => item.entryId));
  const fresh = [...new Set(entryIds)].filter(entryId => !known.has(entryId));
  if (!fresh.length) return;
  if (there.length + fresh.length > COLLECTION_SIZE) full();
  const last = Math.max(-1, ...there.map(item => item.position));
  await tx.showcaseCollectionItem.createMany({ data: fresh.map((entryId, i) => ({ collectionId, entryId, position: last + 1 + i })) });
}

/**
 * What saving these words writes: nothing when they are unchanged. Words that already passed, and no words at all, need no check;
 * anything else is checked under a new revision, so an answer about earlier words never applies to these.
 */
function rewritten(row: { title?: string; intro: string; shownTitle?: string | null; shownIntro: string; wordsRevision: number }, next: { title?: string; intro: string }) {
  if (row.intro === next.intro && row.title === next.title) return {};
  const passed = next.intro === row.shownIntro && (next.title === undefined ? true : next.title === row.shownTitle);
  const nothing = next.title === undefined && !next.intro;
  return {
    ...next,
    ...(nothing ? { shownIntro: '' } : {}),
    wordsState: passed || nothing ? 'passed' : 'checking',
    wordsRevision: row.wordsRevision + 1,
    wordsUpdatedAt: new Date(),
  };
}

/** The ids in the order given, then whatever the editor did not have in front of them, in the order it was in. */
function ordered(current: string[], wanted: string[]) {
  const known = new Set(current);
  const first = [...new Set(wanted)].filter(one => known.has(one));
  const taken = new Set(first);
  return [...first, ...current.filter(one => !taken.has(one))];
}

async function findCollection(tx: Tx, universeId: string, collectionId: string) {
  return (await tx.showcaseCollection.findFirst({ where: { id: collectionId, universeId } })) ?? unavailable();
}

async function findEntry(tx: Tx, universeId: string, entryId: string) {
  return (await tx.showcaseEntry.findFirst({ where: { id: entryId, universeId } })) ?? unavailable();
}

/** Is this exact version still the maker's to show here? */
async function stillOffered(tx: Tx, universeId: string, userId: string, work: Offered) {
  if (!(await ownWorks(tx, [{ ...work, makerId: userId }])).size) changed();
  if (work.contentHash && (await removedPages(tx, universeId, [work.contentHash])).size) throw new GalleryError('removed');
}

type Place = { isPublic: boolean; member: boolean; organiser: boolean };

async function offer(tx: Tx, userId: string, here: Place, command: Extract<Write, { action: 'offer' }>, work: Offered | null) {
  const { universeId, kind, subjectId } = command;
  const { organiser } = here;
  const collectionId = command.collectionId ?? null;
  const collection = collectionId ? await findCollection(tx, universeId, collectionId) : null;
  // Who would see it: the collection's choice, or the page's
  const seenBy = (collection?.audience ?? (here.isPublic ? 'anyone' : 'members')) as Audience;
  if (seenBy === 'members' && !here.member) unavailable();
  // A collection whose words have not passed yet is known to organisers only
  if (collection && seenBy === 'anyone' && collection.shownTitle === null && !organiser) unavailable();
  if (command.audience && command.audience !== seenBy) changed();
  // Someone banned from the universe, or one of its worlds, cannot offer
  if (await shutOut(universeId, userId, new Date(), tx)) unavailable();
  if (!(await activeAccount(tx, userId))) unavailable();
  const found = await tx.showcaseEntry.findUnique({ where: { universeId_kind_subjectId: { universeId, kind, subjectId } }, include: { items: true } });
  // An entry that was made by someone who no longer owns the work is theirs no longer
  const existing = found && found.makerId === userId ? found : null;
  // One entry has one version. One already added for anyone follows the live version on Discover, so a members collection
  // takes it as it is: it is shown and offered at that version
  const followsDiscover = seenBy === 'members' && !!existing?.addedAt && existing.audience === 'anyone' && (await liveWorks(tx, [existing])).size > 0;
  const offeredTo: Audience = followsDiscover ? 'anyone' : seenBy;
  if (offeredTo === 'anyone') {
    const [published] = await listed(tx, { refs: [{ kind, subjectId }] });
    if (!published || published.ownerId !== userId) throw new GalleryError('not_listed');
  } else {
    if (!work) unavailable();
    await stillOffered(tx, universeId, userId, work);
  }
  const exact = offeredTo === 'members' ? { version: work!.version, contentHash: work!.contentHash } : { version: null, contentHash: null };

  if (found && !existing) await tx.showcaseEntry.delete({ where: { id: found.id } });
  if (existing) {
    const there = collectionId
      ? existing.items.some(item => item.collectionId === collectionId)
      : !!existing.addedAt && (seenBy === 'anyone'
        ? existing.audience === 'anyone'
        : existing.audience === 'members' || (await liveWorks(tx, [existing])).size > 0);
    if (there) return;
    const same = existing.offer === 'waiting' && existing.offerCollectionId === collectionId && askedFor(existing) === offeredTo &&
      (offeredTo === 'anyone' || existing.version === exact.version);
    if (same && !organiser) return;
  }

  const since = new Date(Date.now() - HOUR_MS);
  if (!organiser) {
    if ((await tx.discoverEvent.count({ where: { actorId: userId, kind: OFFER_EVENT, createdAt: { gt: since } } })) >= MAX_OFFERS_PER_HOUR) {
      throw new GalleryError('too_many', 429);
    }
    if (existing?.offer !== 'waiting') await room(tx, universeId, { offer: 'waiting' }, MAX_WAITING);
    await tx.discoverEvent.create({ data: { kind: OFFER_EVENT, actorId: userId, data: {} } });
  }

  const asked = { offer: 'waiting', offerCollectionId: collectionId, offerAudience: offeredTo, offeredAt: new Date() };
  // Who sees an entry already added stays as it is until an organiser adds the offer. Its members-only version moves to the
  // one offered, as its maker's own update does: what the organiser looks at is what goes in
  const changes = !existing?.addedAt
    ? { audience: offeredTo, ...exact }
    : offeredTo === 'members' ? exact : {};
  const row = existing
    ? await tx.showcaseEntry.update({ where: { id: existing.id }, data: { ...asked, ...changes } })
    : await tx.showcaseEntry.create({ data: { universeId, kind, subjectId, makerId: userId, ...asked, audience: offeredTo, ...exact } });
  // An organiser offering their own work has nobody else to ask
  if (organiser) await place(tx, row, collectionId);
}

async function change(tx: Tx, userId: string, command: Write, work: Offered | null) {
  const { universeId } = command;
  // One change at a time in one Showcase, and the universe held as it is: it cannot turn private half way through
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('showcase'), hashtext(${universeId}))`;
  const [universe] = await tx.$queryRaw<{ is_public: boolean }[]>`SELECT is_public FROM universes WHERE id = ${universeId} FOR SHARE`;
  if (!universe) unavailable();
  const access = await libraryAccess(universeId, userId, new Date(), tx);
  const organiser = !!access?.organize;

  // A maker takes their own work back or out whatever has become of the page
  if (command.action === 'takeBack' || command.action === 'takeOut') {
    const row = await findEntry(tx, universeId, command.entryId);
    const own = row.makerId === userId;
    if (command.action === 'takeOut') {
      if (!own && !organiser) unavailable();
      await tx.showcaseEntry.delete({ where: { id: row.id } });
      return;
    }
    if (!own) unavailable();
    if (!row.addedAt) await tx.showcaseEntry.delete({ where: { id: row.id } });
    else await tx.showcaseEntry.update({ where: { id: row.id }, data: { offer: null, offerCollectionId: null, offerAudience: null } });
    return;
  }

  // A private universe's Showcase is its members' alone
  if (!universe.is_public && !access) unavailable();
  if (command.action === 'open') {
    if (!organiser) unavailable();
    await tx.showcase.upsert({ where: { universeId }, create: { universeId }, update: { closedAt: null } });
    return;
  }
  const showcase = await tx.showcase.findUnique({ where: { universeId } });
  if (!showcase || showcase.closedAt) unavailable();
  if (command.action === 'offer') {
    // Held, so two offers by one person in two universes are counted one after the other
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('showcase-offer'), hashtext(${userId}))`;
    return offer(tx, userId, { isPublic: universe.is_public, member: !!access, organiser }, command, work);
  }
  if (command.action === 'update') {
    const row = await findEntry(tx, universeId, command.entryId);
    // Only its maker, while still a member, and only what members see
    if (row.makerId !== userId || !access || (row.audience !== 'members' && !(row.offer && askedFor(row) === 'members'))) unavailable();
    if (!work || work.kind !== row.kind || work.subjectId !== row.subjectId) changed();
    await stillOffered(tx, universeId, userId, work);
    await tx.showcaseEntry.update({ where: { id: row.id }, data: { version: work.version, contentHash: work.contentHash } });
    return;
  }

  // Everything below arranges the page
  if (!organiser) unavailable();
  if (command.action === 'close') {
    await tx.showcase.update({ where: { universeId }, data: { closedAt: new Date() } });
  } else if (command.action === 'answer') {
    const row = await findEntry(tx, universeId, command.entryId);
    // The maker may have taken it back, or asked for another collection, since the organiser looked
    if (row.offer !== 'waiting' || row.offerCollectionId !== command.collectionId) changed();
    if (!command.add) {
      await tx.showcaseEntry.update({ where: { id: row.id }, data: { offer: 'declined' } });
      return;
    }
    if (askedFor(row) === 'anyone') {
      if (!(await liveWorks(tx, [row])).size) changed();
    } else {
      const own = (await ownWorks(tx, [row])).get(key(row as Ref));
      // What the organiser looked at is gone, or was removed by the Universe team
      if (!own || (own.kind === 'brick_template' && own.latest !== own.version)) changed();
      if (row.contentHash && (await removedPages(tx, universeId, [row.contentHash])).size) changed();
    }
    await place(tx, row, row.offerCollectionId);
  } else if (command.action === 'save') {
    await tx.showcase.update({ where: { universeId }, data: rewritten(showcase, { intro: command.intro }) });
    await tx.showcaseEntry.deleteMany({ where: { universeId, addedAt: { not: null }, id: { in: command.removed } } });
    const entries = await tx.showcaseEntry.findMany({ where: { universeId, addedAt: { not: null } }, orderBy: [{ position: 'asc' }, { offeredAt: 'asc' }, { id: 'asc' }], select: { id: true } });
    for (const [position, entryId] of ordered(entries.map(row => row.id), command.entries).entries()) {
      await tx.showcaseEntry.update({ where: { id: entryId }, data: { position } });
    }
    const collections = await tx.showcaseCollection.findMany({ where: { universeId }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }], select: { id: true } });
    for (const [position, collectionId] of ordered(collections.map(row => row.id), command.collections).entries()) {
      await tx.showcaseCollection.update({ where: { id: collectionId }, data: { position } });
    }
  } else if (command.action === 'createCollection') {
    const collections = await tx.showcaseCollection.aggregate({ where: { universeId }, _count: true, _max: { position: true } });
    if (collections._count >= MAX_COLLECTIONS) throw new GalleryError('too_many');
    const seenBy = command.audience ?? (universe.is_public ? 'anyone' : 'members');
    const made = await tx.showcaseCollection.create({
      data: {
        universeId, title: command.title, intro: command.intro ?? '', audience: seenBy, position: (collections._max.position ?? -1) + 1,
        // Members' words wait for no check and are never sent to one
        ...(seenBy === 'members' ? { wordsState: 'passed' } : {}),
      },
    });
    return made.id;
  } else if (command.action === 'deleteCollection') {
    await findCollection(tx, universeId, command.collectionId);
    // An offer of work already in the Showcase was only ever for this collection, so it ends with it
    await tx.showcaseEntry.updateMany({
      where: { universeId, offerCollectionId: command.collectionId, addedAt: { not: null } },
      data: { offer: null, offerCollectionId: null },
    });
    await tx.showcaseCollection.delete({ where: { id: command.collectionId } });
  } else if (command.action === 'saveCollection') {
    const { collectionId } = command;
    const collection = await findCollection(tx, universeId, collectionId);
    const words = { title: command.title, intro: command.intro };
    await tx.showcaseCollection.update({ where: { id: collectionId }, data: collection.audience === 'members' ? words : rewritten(collection, words) });
    await tx.showcaseCollectionItem.deleteMany({ where: { collectionId, entryId: { in: command.removed } } });
    // Only what is in the Showcase can be put in one of its collections, and in an "anyone" one only what its maker let anyone see
    const added = await tx.showcaseEntry.findMany({
      where: { universeId, addedAt: { not: null }, id: { in: command.entries }, ...(collection.audience === 'anyone' ? { audience: 'anyone' } : {}) },
      select: { id: true },
    });
    const allowed = new Set(added.map(row => row.id));
    await putInCollection(tx, collectionId, command.entries.filter(entryId => allowed.has(entryId)));
    const items = await tx.showcaseCollectionItem.findMany({ where: { collectionId }, orderBy: { position: 'asc' } });
    for (const [position, entryId] of ordered(items.map(item => item.entryId), command.entries).entries()) {
      await tx.showcaseCollectionItem.update({ where: { collectionId_entryId: { collectionId, entryId } }, data: { position } });
    }
  }
}

/**
 * The maker's creation a members-only offer or update is of, read before the write (storage is not asked under a lock). Null when
 * this command needs none, or the work is not theirs.
 */
async function workFor(viewer: Viewer, command: Write, files: ArtifactFiles): Promise<Offered | null> {
  if (command.action !== 'offer' && command.action !== 'update') return null;
  return prisma.$transaction(async tx => {
    const userId = await signedIn(tx, viewer);
    // Members' work is read for members alone
    if (!(await libraryAccess(command.universeId, userId, new Date(), tx))) return null;
    if (command.action === 'update') {
      const row = await tx.showcaseEntry.findFirst({ where: { id: command.entryId, universeId: command.universeId, makerId: userId } });
      return row ? offeredWork(tx, files, userId, row as Ref) : null;
    }
    const collection = command.collectionId
      ? await tx.showcaseCollection.findFirst({ where: { id: command.collectionId, universeId: command.universeId }, select: { audience: true } })
      : null;
    const universe = await tx.universe.findUnique({ where: { id: command.universeId }, select: { isPublic: true } });
    const members = collection ? collection.audience === 'members' : universe?.isPublic === false;
    return members ? offeredWork(tx, files, userId, command, command.version) : null;
  }, { timeout: 20_000 });
}

/**
 * One command or read from the game. A read answers the view; a change answers the view as it now is, so the screen never guesses.
 */
export async function showcases(viewer: Viewer, input: unknown, files: ArtifactFiles = artifactFiles) {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) invalid();
  const command = parsed.data;
  if (command.action === 'get') {
    if (!command.universeId === !command.roomUrl) invalid();
    const universeId = command.universeId ?? (await universeOfRoom(command.roomUrl!));
    return { showcase: universeId ? await readShowcase(universeId, viewer) : null };
  }
  if (command.action === 'candidates') return candidates(viewer, command.universeId, command.collectionId);
  if (command.action === 'openEntry') return openShowcaseEntry(viewer, command.universeId, command.entryId);
  if (command.action === 'left') return leftBehind(viewer);
  const work = await workFor(viewer, command, files);
  const createdId = await retryOnDeadlock(() => prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const userId = await signedIn(tx, viewer);
    return change(tx, userId, command, work);
  }, { timeout: 20_000 }));
  return { showcase: await readShowcase(command.universeId, viewer), ...(typeof createdId === 'string' ? { createdId } : {}) };
}
