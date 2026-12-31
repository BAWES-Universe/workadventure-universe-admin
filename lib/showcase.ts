import type { Prisma, ShowcaseEntry } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { retryOnDeadlock } from '@/lib/deadlock';
import { COLLECTION_SIZE, MAX_COLLECTIONS, withFaces } from '@/lib/discover-collections';
import { activeAccount, description, GalleryError, id, invalid, signedIn, snapshot, title, unavailable, type Tx, type Viewer } from '@/lib/discover-gallery';
import { entry, key, listed, missing, withStars, type Ref, type Selection } from '@/lib/discover-selection';
import { libraryAccess, shutOut } from '@/lib/library-service';
import { parsePlayUri } from '@/lib/utils';

/**
 * The Showcase (31 Dec): one public page per universe, of work its makers offered and an organiser added, with named collections.
 *
 *  - An entry points to the maker's own artifact or Brick template, never to a Library team copy, and is shown only while that work is
 *    on Discover, at the live version: it is read from the listing every time (lib/discover-selection listed), so a listing that ends, is
 *    held or is removed drops out at once. Its maker and the organisers keep a nameless placeholder, so they can take it out.
 *  - A maker offers (member or not); an organiser adds. Until then only the maker and the organisers know of it. The maker takes it back
 *    or out at any time; an organiser says no or takes it out. Leaving the universe changes nothing.
 *  - Organisers are the people who may organise the team Library (mayOrganize: the owner, Admins, Editors).
 *  - Every entry and collection stores who may see it. Only "anyone" is written and only "anyone" is read here; an entry never reaches
 *    more people than its maker agreed to.
 *  - A private universe has no Showcase. One that turns private is closed by a database trigger until an organiser opens it again.
 *  - Nothing returned says who is a member: a maker is named exactly as Discover names them.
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
const writes = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('open'), ...target }),
  z.strictObject({ action: z.literal('close'), ...target }),
  // One Done in the editor: the words, the order of works and collections, and what was taken out
  z.strictObject({ action: z.literal('save'), ...target, intro: description, entries: ids, removed: ids, collections: ids }),
  z.strictObject({ action: z.literal('createCollection'), ...target, title, intro: description.optional() }),
  z.strictObject({ action: z.literal('saveCollection'), ...target, collectionId: id, title, intro: description, entries: ids, removed: ids }),
  z.strictObject({ action: z.literal('deleteCollection'), ...target, collectionId: id }),
  z.strictObject({ action: z.literal('offer'), ...target, collectionId: id.optional(), ...subject }),
  z.strictObject({ action: z.literal('answer'), ...target, entryId: id, collectionId: id.nullable(), add: z.boolean() }),
  z.strictObject({ action: z.literal('takeBack'), ...target, entryId: id }),
  z.strictObject({ action: z.literal('takeOut'), ...target, entryId: id }),
]);
const reads = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('get'), universeId: id.optional(), roomUrl: z.string().max(2000).optional() }),
  z.strictObject({ action: z.literal('candidates'), ...target, collectionId: id.optional() }),
]);
const requestSchema = z.union([reads, writes]);
type Write = z.infer<typeof writes>;

const full = (): never => { throw new GalleryError('full'); };
const changed = (): never => { throw new GalleryError('changed'); };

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

/**
 * The Showcase as this viewer may see it, or null when there is none for them: a private universe, or one never opened or closed
 * (which only its organisers hear of, so they can open it).
 */
export async function showcaseView(tx: Tx, universeId: string, viewer: Viewer) {
  const universe = await tx.universe.findUnique({ where: { id: universeId }, select: { id: true, name: true, isPublic: true } });
  if (!universe?.isPublic) return null;
  const userId = await viewerId(tx, viewer);
  const organiser = !!userId && !!(await libraryAccess(universeId, userId, new Date(), tx))?.organize;
  const showcase = await tx.showcase.findUnique({
    where: { universeId },
    include: {
      collections: { where: { audience: 'anyone' }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }], include: { items: { orderBy: { position: 'asc' } } } },
      entries: { where: { audience: 'anyone' }, orderBy: [{ position: 'asc' }, { offeredAt: 'asc' }, { id: 'asc' }] },
    },
  });
  const open = !!showcase && !showcase.closedAt;
  if (!open && !organiser) return null;
  // Organisers see what they wrote and where its check stands; everyone else what last passed
  const checking = (state: string) => (organiser && state !== 'passed' ? (state as 'checking' | 'needs_changes' | 'cant_verify') : undefined);
  const collections = (showcase?.collections ?? []).filter(collection => organiser || collection.shownTitle !== null);
  const rows = showcase?.entries ?? [];
  // What waits for an answer is for its maker and the organisers only
  const shown = rows.filter(row => row.addedAt || organiser || row.makerId === userId);
  const live = await liveWorks(tx, shown);
  // A work that left Discover still holds its place: its maker and the organisers get it without a name, to take it out
  const work = (row: ShowcaseEntry) => {
    const item = live.get(key(row as Ref));
    if (item) return { ...entry(item), entryId: row.id, mine: item.ownerId === userId };
    const mine = row.makerId === userId;
    return mine || organiser ? { ...missing({ kind: (row as Ref).kind, subjectId: row.subjectId, version: 1, epoch: null, listingId: null }, false), entryId: row.id, mine } : undefined;
  };
  const added = rows.filter(row => row.addedAt).flatMap(row => work(row) ?? []);
  const inShowcase = new Set(added.map(item => item.entryId));
  const waiting = (row: ShowcaseEntry) => {
    const item = work(row);
    return item ? [{ entryId: row.id, collectionId: row.offerCollectionId, state: row.offer as 'waiting' | 'declined', item }] : [];
  };
  const offers = rows.filter(row => row.offer).sort((a, b) => a.offeredAt.getTime() - b.offeredAt.getTime() || a.id.localeCompare(b.id));
  return {
    universeId: universe.id,
    universeName: universe.name,
    open,
    organiser,
    intro: (organiser ? showcase?.intro : showcase?.shownIntro) ?? '',
    introState: checking(showcase?.wordsState ?? 'passed'),
    // While new words wait, whether others still see earlier ones. A collection with neither is on show to organisers only.
    introEarlier: checking(showcase?.wordsState ?? 'passed') && showcase?.shownIntro ? true : undefined,
    entries: added,
    collections: collections.map(collection => ({
      id: collection.id,
      title: organiser ? collection.title : collection.shownTitle!,
      intro: organiser ? collection.intro : collection.shownIntro,
      state: checking(collection.wordsState),
      earlier: checking(collection.wordsState) && collection.shownTitle !== null ? true : undefined,
      entryIds: collection.items.map(item => item.entryId).filter(entryId => inShowcase.has(entryId)),
    })),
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
  const byId = new Map(starred.map(item => [item.entryId, item]));
  const again = (item: (typeof view.entries)[number]) => byId.get(item.entryId) ?? item;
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

async function candidates(viewer: Viewer, universeId: string, collectionId: string | undefined) {
  const { items, total } = await snapshot(async tx => {
    const userId = await signedIn(tx, viewer);
    const view = await showcaseView(tx, universeId, viewer);
    if (!view?.open) unavailable();
    const mine = await listed(tx, { maker: userId });
    const rows = await tx.showcaseEntry.findMany({ where: { universeId, makerId: userId }, include: { items: true } });
    // Left out: what is already where it would be offered, and what already waits to go there
    const taken = new Set(rows.filter(row => {
      const there = collectionId ? row.items.some(item => item.collectionId === collectionId) : !!row.addedAt;
      const asked = row.offer === 'waiting' && row.offerCollectionId === (collectionId ?? null);
      return there || asked;
    }).map(row => key(row as Ref)));
    return { items: mine.filter(item => !taken.has(key(item))).map(item => entry(item)), total: mine.length };
  });
  const [faced] = await withFaces([{ id: 'showcase', ownerName: null, entries: items }]);
  return { items: faced.entries, total };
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
  await tx.showcaseEntry.update({ where: { id: row.id }, data: { addedAt: row.addedAt ?? new Date(), position, offer: null, offerCollectionId: null } });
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
  return (await tx.showcaseCollection.findFirst({ where: { id: collectionId, universeId, audience: 'anyone' } })) ?? unavailable();
}

async function findEntry(tx: Tx, universeId: string, entryId: string) {
  return (await tx.showcaseEntry.findFirst({ where: { id: entryId, universeId } })) ?? unavailable();
}

async function offer(tx: Tx, userId: string, organiser: boolean, command: Extract<Write, { action: 'offer' }>) {
  const { universeId, kind, subjectId } = command;
  const collectionId = command.collectionId ?? null;
  // A collection whose words have not passed yet is known to organisers only
  if (collectionId && (await findCollection(tx, universeId, collectionId)).shownTitle === null && !organiser) unavailable();
  // Someone banned from the universe, or one of its worlds, cannot offer
  if (await shutOut(universeId, userId, new Date(), tx)) unavailable();
  if (!(await activeAccount(tx, userId))) unavailable();
  const [work] = await listed(tx, { refs: [{ kind, subjectId }] });
  if (!work || work.ownerId !== userId) throw new GalleryError('not_listed');

  const found = await tx.showcaseEntry.findUnique({ where: { universeId_kind_subjectId: { universeId, kind, subjectId } }, include: { items: true } });
  // An entry that was made by someone who no longer owns the work is theirs no longer
  const existing = found && found.makerId === userId ? found : null;
  if (found && !existing) await tx.showcaseEntry.delete({ where: { id: found.id } });
  if (existing) {
    if (collectionId ? existing.items.some(item => item.collectionId === collectionId) : existing.addedAt) return;
    if (existing.offer === 'waiting' && existing.offerCollectionId === collectionId && !organiser) return;
  }

  const since = new Date(Date.now() - HOUR_MS);
  if (!organiser) {
    if ((await tx.discoverEvent.count({ where: { actorId: userId, kind: OFFER_EVENT, createdAt: { gt: since } } })) >= MAX_OFFERS_PER_HOUR) {
      throw new GalleryError('too_many', 429);
    }
    if (existing?.offer !== 'waiting') await room(tx, universeId, { offer: 'waiting' }, MAX_WAITING);
    await tx.discoverEvent.create({ data: { kind: OFFER_EVENT, actorId: userId, data: {} } });
  }

  const asked = { offer: 'waiting', offerCollectionId: collectionId, offeredAt: new Date() };
  const row = existing
    ? await tx.showcaseEntry.update({ where: { id: existing.id }, data: asked })
    : await tx.showcaseEntry.create({ data: { universeId, kind, subjectId, makerId: userId, ...asked } });
  // An organiser offering their own work has nobody else to ask
  if (organiser) await place(tx, row, collectionId);
}

async function change(tx: Tx, userId: string, command: Write) {
  const { universeId } = command;
  // One change at a time in one Showcase, and the universe held as it is: it cannot turn private half way through
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('showcase'), hashtext(${universeId}))`;
  const [universe] = await tx.$queryRaw<{ is_public: boolean }[]>`SELECT is_public FROM universes WHERE id = ${universeId} FOR SHARE`;
  if (!universe) unavailable();
  const organiser = !!(await libraryAccess(universeId, userId, new Date(), tx))?.organize;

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
    else await tx.showcaseEntry.update({ where: { id: row.id }, data: { offer: null, offerCollectionId: null } });
    return;
  }

  if (!universe.is_public) unavailable();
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
    return offer(tx, userId, organiser, command);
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
    if (!(await liveWorks(tx, [row])).size) changed();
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
    const made = await tx.showcaseCollection.create({
      data: { universeId, title: command.title, intro: command.intro ?? '', position: (collections._max.position ?? -1) + 1 },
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
    await tx.showcaseCollection.update({ where: { id: collectionId }, data: rewritten(collection, { title: command.title, intro: command.intro }) });
    await tx.showcaseCollectionItem.deleteMany({ where: { collectionId, entryId: { in: command.removed } } });
    // Only what is in the Showcase can be put in one of its collections
    const added = await tx.showcaseEntry.findMany({ where: { universeId, addedAt: { not: null }, id: { in: command.entries } }, select: { id: true } });
    const allowed = new Set(added.map(row => row.id));
    await putInCollection(tx, collectionId, command.entries.filter(entryId => allowed.has(entryId)));
    const items = await tx.showcaseCollectionItem.findMany({ where: { collectionId }, orderBy: { position: 'asc' } });
    for (const [position, entryId] of ordered(items.map(item => item.entryId), command.entries).entries()) {
      await tx.showcaseCollectionItem.update({ where: { collectionId_entryId: { collectionId, entryId } }, data: { position } });
    }
  }
}

/**
 * One command or read from the game. A read answers the view; a change answers the view as it now is, so the screen never guesses.
 */
export async function showcases(viewer: Viewer, input: unknown) {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) invalid();
  const command = parsed.data;
  if (command.action === 'get') {
    if (!command.universeId === !command.roomUrl) invalid();
    const universeId = command.universeId ?? (await universeOfRoom(command.roomUrl!));
    return { showcase: universeId ? await readShowcase(universeId, viewer) : null };
  }
  if (command.action === 'candidates') return candidates(viewer, command.universeId, command.collectionId);
  const createdId = await retryOnDeadlock(() => prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const userId = await signedIn(tx, viewer);
    return change(tx, userId, command);
  }, { timeout: 20_000 }));
  return { showcase: await readShowcase(command.universeId, viewer), ...(typeof createdId === 'string' ? { createdId } : {}) };
}
