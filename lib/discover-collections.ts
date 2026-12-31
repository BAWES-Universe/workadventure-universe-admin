import type { DiscoverCollection, DiscoverCollectionEntry, Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { lockForSelection } from '@/lib/discover';
import { retryOnDeadlock } from '@/lib/deadlock';
import { activeAccount, description, GalleryError, id, invalid, signedIn, snapshot, title, unavailable, type Tx, type Viewer } from './discover-gallery';
import { choice, entry, key, listed, missing, privateItems, withStars, type Choice, type Selection } from './discover-selection';
import { shownPeople } from './discover-credit';
import { wokaLayersForMany } from './woka-avatar';

// One atomic, ordered selection fits one full listOnDiscover page. This is also
// GitHub REST's standard maximum page size (github/docs, using-pagination-in-the-rest-api).
export const COLLECTION_SIZE = 100;
// A member's own collections are bounded so "mine" and a maker page stay one page of the same size.
// Curated collections belong to Universe and are not counted.
export const MAX_COLLECTIONS = 100;
const ref = { kind: z.enum(['artifact', 'brick_template']), subjectId: id };
const version = z.int32().positive();
const edits = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('create'), title, intro: description.optional() }),
  z.strictObject({ action: z.literal('rename'), id, title, intro: description.optional() }),
  z.strictObject({ action: z.literal('add'), id, ...ref, version: version.optional() }),
  z.strictObject({ action: z.literal('replace'), id, ...ref, version, listingId: id.optional(), epoch: z.int32().positive().optional() }),
  z.strictObject({ action: z.literal('remove'), id, ...ref }),
  z.strictObject({ action: z.literal('reorder'), id, order: z.array(z.strictObject(ref)).max(COLLECTION_SIZE) }),
  // One Done in the editor: the words, the order, what was taken out and what was added, all or nothing
  z.strictObject({
    action: z.literal('save'), id, title, intro: description.optional(),
    entries: z.array(z.strictObject({ ...ref, add: z.boolean().optional() })).max(COLLECTION_SIZE),
    removed: z.array(z.strictObject(ref)).max(COLLECTION_SIZE),
  }),
  z.strictObject({ action: z.literal('publish'), id }),
  z.strictObject({ action: z.literal('private'), id }),
  z.strictObject({ action: z.literal('delete'), id }),
  z.strictObject({ action: z.literal('pin'), id, pinned: z.boolean() }),
]);

const reads = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('mine') }),
  z.strictObject({ action: z.literal('get'), id }),
  z.strictObject({ action: z.literal('curated') }),
  z.strictObject({ action: z.literal('candidates') }),
]);
const requestSchema = z.union([reads, edits]);
type Edit = z.infer<typeof edits>;
type Collection = DiscoverCollection & { entries: DiscoverCollectionEntry[] };
const include = { entries: { orderBy: { position: 'asc' } } } as const;
const failGate = (): never => { throw new GalleryError('not_listed'); };
const guest: Viewer = { person: { signedIn: false }, inChat: false };

function same(a: Choice, b: Choice) {
  return a.listingId === b.listingId && a.epoch === b.epoch && a.version === b.version;
}
function permitted(row: DiscoverCollection, selected: Selection) {
  return row.curated || selected.ownerId === row.ownerId;
}

async function hydrate(tx: Tx, rows: Collection[], owner?: { viewer: Viewer }) {
  if (!rows.length) return [];
  const refs = rows.flatMap(row => row.entries);
  const current = new Map((await listed(tx, { refs })).map(item => [key(item), item]));
  const fallback = new Map<string, Selection>();
  if (owner) {
    // A member's own private entry is shown the way that member can open it (a draft they saved keeps its draft title and version), even
    // when the item is also listed (another maker's page always shows as its listing does). A listing only stands in for the version they saved when they can no longer open it themselves.
    const mine = rows.filter(row => !row.curated && row.state === 'private');
    if (mine.length) {
      for (const item of await privateItems(tx, mine.flatMap(row => row.entries), mine[0].ownerId, owner.viewer)) fallback.set(key(item), item);
    }
  }
  // A shelf belongs to Universe, so no account is named for it
  const names = await shownPeople(tx, rows.filter(row => !row.curated).map(row => row.ownerId));
  const lines = await templateLines(tx, refs);
  return rows.map(row => {
    const entries = row.entries.flatMap(saved => {
      const requiresListing = row.curated || row.state !== 'private';
      const own = !requiresListing ? fallback.get(key(saved)) : undefined;
      const item = current.get(key(saved));
      if (own && own.ownerId === row.ownerId) {
        if (own.version === saved.version) return [entry(own)];
        // What the owner can open now is not the version they saved. The saved one is shown when it is still the listing they chose (with the
        // newer version they could open said next to it); otherwise what can be opened is shown with the version that was saved said next to it.
        // Publishing uses the saved version either way, so the owner is never shown one version and sent another.
        // A save that has no listing yet (made before the page's first listing) stands for the listing of the version it names, once there is one:
        // that is what Make public sends; a save that has a listing stands for exactly that listing and epoch.
        if (item && (saved.listingId !== null ? same(saved, item) : saved.version === item.version)) return [{ ...entry(item), newerVersion: own.version }];
        return [{ ...entry(own), savedVersion: saved.version }];
      }
      if (item && (!requiresListing || permitted(row, item))) {
        const moved = requiresListing && !same(saved, item);
        if (!moved || owner) return [entry(item, moved)];
      }
      // A missing item reveals no old title, identity or version update to a
      // visitor. The saved reference stays only for its curator to act on.
      if (!owner) return [];
      return [own ? entry(own) : missing(saved, requiresListing)];
    });
    const { id, title, intro, state, curated } = row;
    // A Universe shelf is credited to Universe, never to the account that made it.
    const ownerName = curated ? null : names.get(row.ownerId) ?? null;
    const lined = entries.map(item => {
      // The saved version's description goes with a template the viewer may see; an unavailable item says nothing.
      const line = item.unavailable ? undefined : lines.get(item.subjectId + ':' + item.version);
      return line ? { ...item, line } : item;
    });
    return { id, title, intro, state, curated, ownerName, entries: lined, ...(owner && curated ? { pinned: row.pinned } : {}) };
  });
}

/** A curator looking at a newer version is told when it reached Discover. */
async function withListedAt<T extends { entries: { listingId: string | null; reviewReplacement: boolean }[] }>(tx: Tx, rows: T[]) {
  const ids = rows.flatMap(row => row.entries.flatMap(item => (item.reviewReplacement && item.listingId ? [item.listingId] : [])));
  if (!ids.length) return rows;
  const listings = await tx.discoverListing.findMany({ where: { id: { in: ids } }, select: { id: true, listedAt: true } });
  const when = new Map(listings.map(listing => [listing.id, listing.listedAt]));
  return rows.map(row => ({
    ...row,
    entries: row.entries.map(item => {
      const listedAt = item.reviewReplacement && item.listingId ? when.get(item.listingId) : undefined;
      return listedAt ? { ...item, listedAt: listedAt.toISOString() } : item;
    }),
  }));
}

/** The one public line under a row. Only a Brick template has a public description. */
async function templateLines(tx: Tx, refs: DiscoverCollectionEntry[]) {
  const ids = [...new Set(refs.filter(ref => ref.kind === 'brick_template').map(ref => ref.subjectId))];
  const lines = new Map<string, string>();
  if (!ids.length) return lines;
  const versions = await tx.brickTemplateVersion.findMany({ where: { templateId: { in: ids } }, select: { templateId: true, number: true, description: true } });
  for (const version of versions) {
    const line = version.description?.trim().split('\n')[0].trim();
    if (line) lines.set(version.templateId + ':' + version.number, line);
  }
  return lines;
}

/**
 * The picture beside each name, the owner's and each row's. It is read after the collection's transaction, so no connection is held while pictures are looked up,
 * and only where a name is already shown. A picture that cannot be read is left out.
 */
type Credited = { id: string; ownerName: string | null; entries: { kind: string; subjectId: string; makerName: string | null }[] };
export async function withFaces<T extends Credited>(list: T[]): Promise<T[]> {
  const named = list.filter(row => row.ownerName).map(row => row.id);
  const shown = (kind: string) => list.flatMap(row => row.entries.filter(item => item.kind === kind && item.makerName).map(item => item.subjectId));
  const pages = shown('artifact'), templates = shown('brick_template');
  if (!named.length && !pages.length && !templates.length) return list;
  const [owners, artifacts, bricks] = await Promise.all([
    named.length ? prisma.discoverCollection.findMany({ where: { id: { in: named }, curated: false }, select: { id: true, ownerId: true } }) : [],
    pages.length ? prisma.artifact.findMany({ where: { id: { in: pages } }, select: { id: true, ownerId: true } }) : [],
    templates.length ? prisma.brickTemplate.findMany({ where: { id: { in: templates } }, select: { id: true, makerId: true } }) : [],
  ]);
  const personOf = new Map<string, string | null>([
    ...owners.map(row => ['collection:' + row.id, row.ownerId] as const),
    ...artifacts.map(row => ['artifact:' + row.id, row.ownerId] as const),
    ...bricks.map(row => ['brick_template:' + row.id, row.makerId] as const),
  ]);
  const people = [...personOf.values()].filter((id): id is string => !!id);
  const faces = await wokaLayersForMany(people).catch(() => new Map<string, string[]>());
  const face = (subject: string) => {
    const layers = faces.get(personOf.get(subject) ?? '')?.filter(layer => /^https?:\/\//.test(layer));
    return layers?.length ? layers : undefined;
  };
  return list.map(row => {
    const ownerPicture = row.ownerName ? face('collection:' + row.id) : undefined;
    const entries = row.entries.map(item => {
      const makerPicture = item.makerName ? face(item.kind + ':' + item.subjectId) : undefined;
      return makerPicture ? { ...item, makerPicture } : item;
    });
    return { ...row, entries, ...(ownerPicture ? { ownerPicture } : {}) };
  });
}

export async function publicCollections(tx: Tx, filter: { maker: string } | { id: string } | { curated: true }) {
  const where = 'maker' in filter ? { ownerId: filter.maker, curated: false } : 'id' in filter ? { id: filter.id } : { curated: true, pinned: true };
  const rows = await tx.discoverCollection.findMany({ where: { ...where, state: 'public' }, include, orderBy: { updatedAt: 'desc' } });
  if (!rows.length) return [];
  // A curated shelf belongs to Universe, not to the account that made it (its owner column only says who made it): a ban on, or the deletion
  // of, that account never hides or removes it. Only a member's own collection depends on its owner's account.
  const accounts = await tx.user.findMany({
    where: { id: { in: rows.filter(row => !row.curated).map(row => row.ownerId) }, isGuest: false,
      bans: { none: { isActive: true, worldId: null, universeId: null, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] } } },
    select: { id: true },
  });
  const allowed = new Set(accounts.map(a => a.id));
  return hydrate(tx, rows.filter(row => row.curated || allowed.has(row.ownerId)));
}

export async function publicCollection(id: string) {
  const found = await snapshot(async tx => (await publicCollections(tx, { id }))[0] ?? unavailable());
  return (await withFaces([found]))[0];
}

async function lock(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM discover_collections WHERE id = ${id} FOR UPDATE`;
  return tx.discoverCollection.findUnique({ where: { id }, include });
}

async function candidate(tx: Tx, row: DiscoverCollection, saved: Choice[]) {
  if (!saved.length || (!row.curated && !await activeAccount(tx, row.ownerId))) return null;
  const live = new Map((await listed(tx, { refs: saved })).map(item => [key(item), item]));
  const picked: Selection[] = [];
  for (const ref of saved) {
    const item = live.get(key(ref));
    if (!item || !permitted(row, item) || !same(ref, item)) return null;
    picked.push(item);
  }
  return picked;
}

/**
 * Entry point for the decisions subject gate. Every check covers the whole
 * ordered version, never a title in isolation. There is no client verdict route.
 */
export async function collectionCheckSubject(tx: Tx, id: string, revision: number) {
  const row = await tx.discoverCollection.findUnique({ where: { id }, include });
  if (!row || row.revision !== revision || row.state === 'private') return null;
  const items = await candidate(tx, row, row.entries);
  if (!items) return null;
  return { id, revision, title: row.title, intro: row.intro, entries: items.map(item => ({ ...choice(item), title: item.title })) };
}

/** Call inside the engine's handover transaction. A stale selection can never
 * reappear, even if it changes while a provider is answering. */
export async function acceptCollectionCheck(tx: Tx, id: string, revision: number, state: 'public' | 'needs_changes' | 'cant_verify') {
  await lock(tx, id);
  if (!await collectionCheckSubject(tx, id, revision)) return false;
  const result = await tx.discoverCollection.updateMany({ where: { id, revision, state: { not: 'private' } }, data: { state } });
  return result.count === 1;
}

/** Hold the items still until the transaction that validates and writes a selection ends. */
async function lockItems(tx: Tx, refs: Pick<Choice, 'kind' | 'subjectId'>[]) {
  await lockForSelection(tx, [...new Map(refs.map(r => [key(r), r])).values()].map(({ kind, subjectId }) =>
    kind === 'artifact' ? { kind: 'artifact', id: subjectId } : { kind: 'brick_template', id: subjectId }));
}

type Choosing = Extract<Edit, { action: 'replace' | 'add' }>;

/** What may be selected by this command, from what is there now. Takes no lock. */
async function decide(tx: Tx, row: DiscoverCollection, command: Choosing, viewer: Viewer): Promise<Choice> {
  const [item] = await listed(tx, { refs: [command] });
  const strict = row.curated || row.state !== 'private';
  // A replacement that no longer matches what was reviewed is "changed", so the person is asked to review again, never told a rule they kept.
  const stale = (): never => { if (command.action === 'replace') throw new GalleryError('changed'); return failGate(); };
  if (strict && !item) stale();
  if (strict && item && !permitted(row, item)) failGate();
  // What a curator confirmed is one exact listing: another listing, or a new epoch of the same one at the same version, is a new review.
  if (strict && command.action === 'replace' && (command.listingId !== item?.listingId || command.epoch !== item?.epoch)) stale();
  const selected = item && (strict || command.version === undefined || command.version === item.version)
    ? item : (await privateItems(tx, [command], row.ownerId, viewer))[0];
  if (!selected) unavailable();
  if (command.version !== undefined && command.version !== selected.version) stale();
  return choice(selected);
}

async function choose(tx: Tx, row: DiscoverCollection, command: Choosing, viewer: Viewer): Promise<Choice> {
  // Access comes first, from a read that takes no lock: a person who may not select the page is refused before anyone is made to wait for
  // its publication or its listing (the owner's own write to it would otherwise queue behind a request that is about to fail).
  const first = await decide(tx, row, command, viewer);
  // A save that stands for no listing (a draft, or work that is open but not on Discover) holds no listing still, so nothing is locked for it: it
  // is private, never confers access, and is read again from what is there whenever it is shown or published. Another maker's publication
  // changes are not made to wait for it.
  if (first.listingId === null) return first;
  // The listing that is validated below is the one the write stores: a publication change or a listing step waits for this transaction. What
  // was read above is read again under the locks, and only that decides.
  await lockItems(tx, [command]);
  return decide(tx, row, command, viewer);
}

/**
 * What publishing writes for the saved references, or the refusal. A private save can predate the item's first listing: Make public can
 * select that first listing. An existing public selection only changes via the explicit replacement action, never via reorder or
 * republication. Takes no lock.
 */
async function settle(tx: Tx, row: DiscoverCollection, saved: Choice[]): Promise<Choice[]> {
  let next = saved;
  if (row.state === 'private' && !row.curated) {
    const current = new Map((await listed(tx, { refs: next })).map(item => [key(item), item]));
    // A selection the owner saved with a listing (and kept through a withdrawal) is theirs to change: if that listing has moved on (a new
    // version, another listing or a new epoch), publishing again asks for an explicit choice (Replace, or remove and add) and does not
    // quietly put the current listing in its place. Only a save that predates the item's first listing takes the listing that is there.
    next = next.map(one => {
      const item = current.get(key(one)) ?? failGate();
      if (one.listingId !== null && !same(one, item)) throw new GalleryError('changed');
      // A save with no listing is one of two things: made before the page's first listing (the version it names is the one now listed), or a draft
      // version the owner can open that is not listed at all. The second is not the listed version: it is never swapped for it.
      if (one.listingId === null && one.version !== item.version) throw new GalleryError('changed');
      return choice(item);
    });
  }
  if (!await candidate(tx, row, next)) failGate();
  return next;
}

async function change(tx: Tx, ownerId: string, viewer: Viewer, admin: boolean, command: Edit) {
  const result = async (row: Collection) => ({ collection: (await hydrate(tx, [row], { viewer }))[0] });
  if (command.action === 'create') {
    if (!admin) {
      // Serialize one member's creations, so two requests at the limit cannot both pass the count.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('discover-collections'), hashtext(${ownerId}))`;
      if (await tx.discoverCollection.count({ where: { ownerId, curated: false } }) >= MAX_COLLECTIONS) throw new GalleryError('too_many');
    }
    // A curated shelf keeps who made it in `ownerId` (attribution only: Universe owns the shelf, see publicCollections and the trigger).
    const data = { ownerId, curated: admin, title: command.title, intro: command.intro ?? '' };
    return result(await tx.discoverCollection.create({ data, include }));
  }
  // Whose collection it is, from a read that takes no lock: a person who may not edit it is refused before the owner is made to wait for the
  // write lock; the row is read again under the lock, and only that decides.
  const mayEdit = (found: { curated: boolean; ownerId: string } | null) => !!found && found.curated === admin && (admin || found.ownerId === ownerId);
  if (!mayEdit(await tx.discoverCollection.findUnique({ where: { id: command.id }, select: { curated: true, ownerId: true } }))) unavailable();
  const row = await lock(tx, command.id);
  if (!row || !mayEdit(row)) unavailable();
  const where = { id: row.id };
  if (command.action === 'delete') {
    await tx.discoverCollection.delete({ where });
    return { deleted: true };
  }
  if (command.action === 'pin') {
    if (!admin) unavailable();
    if (!command.pinned || row.state !== 'private') {
      return result(await tx.discoverCollection.update({ where, data: { pinned: command.pinned }, include }));
    }
  }
  if (command.action === 'private') {
    return result(await tx.discoverCollection.update({ where, data: { state: 'private', pinned: false, revision: { increment: 1 } }, include }));
  }
  let next: Choice[] = row.entries;
  if (command.action === 'add' || command.action === 'replace') {
    const index = next.findIndex(e => key(e) === key(command));
    if (command.action === 'replace') {
      if (index < 0) unavailable();
      next[index] = await choose(tx, row, command, viewer);
    } else {
      if (index >= 0) return result(row);
      if (next.length >= COLLECTION_SIZE) throw new GalleryError('full');
      next.push(await choose(tx, row, command, viewer));
    }
  } else if (command.action === 'remove') {
    next = next.filter(e => key(e) !== key(command));
    if (next.length === row.entries.length) unavailable();
  } else if (command.action === 'save') {
    const byKey = new Map(next.map(e => [key(e), e]));
    const wanted = new Set(command.entries.map(key));
    if (wanted.size !== command.entries.length) invalid();
    // Something that changed here since the editor was opened is never dropped or brought back by saving over it
    const removed = new Set(command.removed.map(key));
    if (next.some(e => !wanted.has(key(e)) && !removed.has(key(e)))) throw new GalleryError('changed');
    const saved: Choice[] = [];
    for (const one of command.entries) {
      const kept = byKey.get(key(one));
      if (kept) saved.push(kept);
      else if (one.add) saved.push(await choose(tx, row, { action: 'add', id: row.id, kind: one.kind, subjectId: one.subjectId }, viewer));
      else throw new GalleryError('changed');
    }
    next = saved;
  } else if (command.action === 'reorder') {
    const byKey = new Map(next.map(e => [key(e), e]));
    if (command.order.length !== byKey.size || new Set(command.order.map(key)).size !== byKey.size) invalid();
    next = command.order.map(e => byKey.get(key(e)) ?? invalid());
  }

  const publishing = command.action === 'publish' || command.action === 'pin';
  if (publishing) {
    // What may be published is decided first from a read that takes no lock: a saved reference that can no longer be published is refused
    // before anyone is made to wait for its publication or its listing (the page's owner updating or deleting it would otherwise queue behind
    // a request that is about to fail). Only a selection that passes takes the locks, and it is decided again under them (only that decides).
    await settle(tx, row, next);
    await lockItems(tx, next);
    next = await settle(tx, row, next);
    if (row.state !== 'private') return result(row);
  }
  // An edit to public content takes it back to checking in this transaction.
  // Removal of the last entry withdraws the collection.
  const state = next.length && (publishing || row.state !== 'private') ? 'checking' : 'private';
  const data: Prisma.DiscoverCollectionUpdateInput = {
    revision: { increment: 1 }, state, pinned: state !== 'private' && (row.pinned || command.action === 'pin'),
    ...(command.action === 'rename' || command.action === 'save' ? { title: command.title, intro: command.intro ?? row.intro } : {}),
  };
  await tx.discoverCollectionEntry.deleteMany({ where: { collectionId: row.id } });
  if (next.length) {
    await tx.discoverCollectionEntry.createMany({
      data: next.map(({ kind, subjectId, version, listingId, epoch }, position) =>
        ({ collectionId: row.id, kind, subjectId, version, listingId, epoch, position })),
    });
  }
  return result(await tx.discoverCollection.update({ where, data, include }));
}

/** Only the authenticated super-admin route supplies adminId. The strict
 * schemas have no owner, curated, state, revision or verdict fields. */
export async function collections(viewer: Viewer, input: unknown, adminId?: string) {
  const answer = await read(viewer, input, adminId);
  if ('collection' in answer && answer.collection) return { collection: (await withFaces([answer.collection]))[0] };
  if ('collections' in answer && answer.collections) return { collections: await withFaces(answer.collections) };
  return answer;
}

async function read(viewer: Viewer, input: unknown, adminId?: string) {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) invalid();
  const command = parsed.data;
  if (command.action === 'curated') return snapshot(async tx => {
    const rows = (await publicCollections(tx, { curated: true })).filter(row => row.entries.length);
    return { collections: await Promise.all(rows.map(async row => ({ ...row, entries: await withStars(tx, viewer, row.entries) }))) };
  });
  if (command.action === 'get') return snapshot(async tx => {
    if (viewer.person.signedIn) {
      const ownerId = await signedIn(tx, viewer);
      const mine = await tx.discoverCollection.findFirst({ where: { id: command.id, ownerId, curated: false }, include });
      if (mine) return { collection: (await hydrate(tx, [mine], { viewer }))[0] };
    }
    return { collection: (await publicCollections(tx, { id: command.id }))[0] ?? unavailable() };
  });
  if (command.action === 'candidates') {
    if (!adminId) unavailable();
    return snapshot(async tx => ({ items: (await listed(tx, { admin: true })).map(item => entry(item)) }));
  }
  if (command.action === 'mine') return snapshot(async tx => {
    const where = adminId ? { curated: true } : { ownerId: await signedIn(tx, viewer), curated: false };
    const rows = await tx.discoverCollection.findMany({ where, include, orderBy: { updatedAt: 'desc' } });
    const found = await hydrate(tx, rows, { viewer });
    return { collections: adminId ? await withListedAt(tx, found) : found };
  });
  // The locks that keep a selection valid until it is written can meet another writer's locks in the opposite order (a legacy copy's deletion
  // takes an item's lock and then updates its copies' pages, retireDiscoverOf). The database ends one of the two with a deadlock (the deletion
  // repeats itself in the same way); when it is this one, nothing was written, and the whole edit (every read and check) is made again.
  return retryOnDeadlock(() => prisma.$transaction(async tx => {
    const ownerId = adminId ?? await signedIn(tx, viewer);
    if (adminId) {
      const present = await tx.$queryRaw`SELECT id FROM users WHERE id = ${adminId} FOR KEY SHARE`;
      if (!Array.isArray(present) || !present.length) unavailable();
    }
    return change(tx, ownerId, viewer, !!adminId, command);
  }));
}

export function adminCollections(userId: string, input: unknown) {
  return collections(guest, input, userId);
}
