import { Prisma, type DiscoverItem, type DiscoverListing } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import {
  CHOSEN_SHELF_SQL,
  DiscoverError,
  activeShelf,
  resolveShelf,
  type ChoiceState,
  type ShelfSource,
} from '@/lib/discover-shelves';
import {
  isCantVerifyReason,
  isNeedsChangesReason,
  reasonOf,
  type CantVerifyReason,
  type NeedsChangesReason,
  type OffReason,
  type ReasonCode,
} from '@/lib/discover-reasons';

/**
 * Discover listing core (10 Dec 2026): what puts a published version "On Discover", and what takes it off at once.
 *
 * Agreed rules (discover-agreed-summary-v1-2 "Versions (D13)", discover-review-agreed-v2-1 sections 3 and 4c):
 *  - "On Discover" is a SETTING of the item (an artifact or a Brick template). There is no submit or send-for-review step anywhere. Only the
 *    exact version that is published now is ever a candidate; a draft is never one.
 *  - Every candidate version has its own listing, with one of five states: checking, on_discover, needs_changes, cant_verify, off. A reason
 *    is one of the fixed codes of lib/discover-reasons.ts.
 *  - D13: publishing a new version takes the old listing off AT ONCE (in the same database step as the publish) and starts a new check.
 *    Rolling back to an older version never brings an old listing back: it starts a new check like any new version. Unpublishing, narrower
 *    access, deleting and turning the setting Off beat every pending check.
 *  - A check result is accepted only for the exact check that was asked for (the listing's epoch) and only if, at that moment, the version
 *    is still published, still On Discover and still permitted. Otherwise it is dropped.
 *  - A check never grants a Pick. Passing means "listed in New", nothing more.
 *
 * Design: `reconcileDiscover` is the one place that turns the item's CURRENT state into listings. Every write that can change what is
 * published or who can open it (publish, unpublish, sharing, a Brick's delete or undo, stop sharing, a new template version) calls it in the
 * SAME transaction, and a result is accepted through it too, so no path can leave a listing the item does not allow. Lists read the item
 * again (listOnDiscover), so even a listing that somehow outlived its item is never shown.
 *
 * Nothing here sends anything to a model or a provider: a listing in "checking" is a row the check engine reads (listChecking).
 */

export { DiscoverError } from '@/lib/discover-shelves';

type Db = Prisma.TransactionClient;

export type ItemRef = { kind: 'artifact'; id: string } | { kind: 'brick_template'; id: string };

export const LISTING_STATES = ['checking', 'on_discover', 'needs_changes', 'cant_verify', 'off'] as const;
export type ListingState = (typeof LISTING_STATES)[number];

const SCOPES_OPEN_BY_LINK = ['link', 'public'];

const itemWhere = (ref: ItemRef): Prisma.DiscoverItemWhereUniqueInput => (ref.kind === 'artifact' ? { artifactId: ref.id } : { brickTemplateId: ref.id });

export const refOf = (item: Pick<DiscoverItem, 'artifactId' | 'brickTemplateId'>): ItemRef =>
  item.artifactId ? { kind: 'artifact', id: item.artifactId } : { kind: 'brick_template', id: item.brickTemplateId as string };

/** One at a time per item. Taken at the start of every step that writes a listing, held to the end of its transaction. */
async function lockSubject(tx: Db, ref: ItemRef): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`discover:${ref.kind}:${ref.id}`}))`;
}

// ---- What can be a candidate ---------------------------------------------------------------------------------------

interface Candidate {
  /** Whether the thing itself is there. */
  exists: boolean;
  /** The one version that may be listed now, or null. */
  version: number | null;
  /** Why there is no version (or, when there is one, why any other version left). */
  whyNone: OffReason;
}

/**
 * The version of this item that may be listed RIGHT NOW, read from the item itself (never from a listing):
 *  - an artifact: owned by a person (a guest's is never listed), open by link or Public, with a published version that still exists, not run out;
 *  - a Brick template: shared with everyone (not by link only, not stopped), its Brick not deleted, its current version.
 */
export async function candidateOf(tx: Db, ref: ItemRef, now: Date): Promise<Candidate> {
  if (ref.kind === 'artifact') {
    const artifact = await tx.artifact.findUnique({ where: { id: ref.id }, select: { ownerId: true, openScope: true, publishedVersion: true, expiresAt: true } });
    if (!artifact) return { exists: false, version: null, whyNone: 'unavailable' };
    if (artifact.ownerId === null || (artifact.expiresAt && artifact.expiresAt <= now)) return { exists: true, version: null, whyNone: 'unavailable' };
    if (!SCOPES_OPEN_BY_LINK.includes(artifact.openScope)) return { exists: true, version: null, whyNone: 'access_narrowed' };
    if (artifact.publishedVersion === null) return { exists: true, version: null, whyNone: 'unpublished' };
    const there = await tx.artifactVersion.findUnique({ where: { artifactId_number: { artifactId: ref.id, number: artifact.publishedVersion } }, select: { id: true } });
    if (!there) return { exists: true, version: null, whyNone: 'unavailable' };
    return { exists: true, version: artifact.publishedVersion, whyNone: 'new_version' };
  }
  const template = await tx.brickTemplate.findUnique({ where: { id: ref.id }, select: { audience: true, stoppedAt: true, currentVersion: true, bot: { select: { deletedAt: true } } } });
  if (!template) return { exists: false, version: null, whyNone: 'unavailable' };
  if (template.bot.deletedAt) return { exists: true, version: null, whyNone: 'unavailable' };
  if (template.stoppedAt) return { exists: true, version: null, whyNone: 'unpublished' };
  if (template.audience !== 'everyone') return { exists: true, version: null, whyNone: 'access_narrowed' };
  return { exists: true, version: template.currentVersion, whyNone: 'new_version' };
}

// ---- The one place that writes listings -----------------------------------------------------------------------------

async function logListing(tx: Db, item: Pick<DiscoverItem, 'id'>, listing: Pick<DiscoverListing, 'id' | 'versionNumber' | 'epoch'>, from: string | null, to: ListingState, reason: ReasonCode | null, actorId: string | null): Promise<void> {
  await tx.discoverEvent.create({ data: { itemId: item.id, listingId: listing.id, kind: 'listing', actorId, data: { version: listing.versionNumber, epoch: listing.epoch, from, to, reason } } });
}

/**
 * Makes the item's listings match what the item allows now. Safe to call again and again. Must run in the transaction that changed the item,
 * so the change and the listing move together. Does nothing for an item nobody ever set "On Discover" for (it has no row).
 *
 *  - Every listing that is not off and is not for the candidate version goes off, with the reason: "owner_off" when the setting is off,
 *    "new_version" when another version is published now, or why there is no candidate.
 *  - When the setting is on and there is a candidate: no listing yet starts Checking; an OFF listing for it (a rollback, a re-widened audience,
 *    the setting turned off and on) starts Checking again with a new epoch, so nothing that was asked of its earlier life can land on it.
 *    A listing that is checking, on Discover, needs changes or cannot be verified is left as it is.
 *  - A listing entering Checking clears the automatic shelf (it is worked out again); the maker's and Universe's choices stay.
 */
export async function reconcileDiscover(tx: Db, ref: ItemRef, options: { now?: Date; actorId?: string | null } = {}): Promise<void> {
  const now = options.now ?? new Date();
  const actorId = options.actorId ?? null;
  await lockSubject(tx, ref);
  const item = await tx.discoverItem.findUnique({ where: itemWhere(ref), include: { listings: true } });
  if (!item) return;
  const candidate = await candidateOf(tx, ref, now);
  const desired = item.onDiscover ? candidate.version : null;
  const leaving: OffReason = !item.onDiscover ? 'owner_off' : candidate.version === null ? candidate.whyNone : 'new_version';
  for (const listing of item.listings) {
    if (listing.state === 'off' || listing.versionNumber === desired) continue;
    await tx.discoverListing.update({ where: { id: listing.id }, data: { state: 'off', reasonCode: leaving, checkQueuedAt: null, listedAt: null } });
    await logListing(tx, item, listing, listing.state, 'off', leaving, actorId);
  }
  if (desired === null) return;
  const current = item.listings.find((listing) => listing.versionNumber === desired);
  let started: DiscoverListing | null = null;
  if (!current) {
    started = await tx.discoverListing.create({ data: { itemId: item.id, versionNumber: desired, state: 'checking', epoch: 1, checkQueuedAt: now } });
    await logListing(tx, item, started, null, 'checking', null, actorId);
  } else if (current.state === 'off') {
    started = await tx.discoverListing.update({ where: { id: current.id }, data: { state: 'checking', reasonCode: null, epoch: { increment: 1 }, checkQueuedAt: now, listedAt: null } });
    await logListing(tx, item, started, 'off', 'checking', null, actorId);
  }
  if (started) await tx.discoverItem.update({ where: { id: item.id }, data: { shelfAutoId: null } });
}

// ---- The maker's setting -------------------------------------------------------------------------------------------

/** What the maker says about the shelf: let Universe choose, New only, or a shelf by id. */
export type ShelfInput = 'auto' | 'none' | { shelfId: string };

export interface DiscoverInput {
  on?: boolean;
  shelf?: ShelfInput;
}

/** The body of the maker's request: "auto", "none" or a shelf id. */
export const discoverFields = {
  on: z.boolean().optional(),
  shelf: z.union([z.literal('auto'), z.literal('none'), z.string().uuid().transform((shelfId) => ({ shelfId }))]).optional(),
};
export const discoverInputSchema = z.object(discoverFields).strict();

async function ensureItem(tx: Db, ref: ItemRef, now: Date): Promise<DiscoverItem> {
  const found = await tx.discoverItem.findUnique({ where: itemWhere(ref) });
  if (found) return found;
  const candidate = await candidateOf(tx, ref, now);
  if (!candidate.exists) throw new DiscoverError('not_found', 404, 'Not found.');
  return tx.discoverItem.create({ data: ref.kind === 'artifact' ? { artifactId: ref.id } : { brickTemplateId: ref.id } });
}

async function retiredIds(tx: Db): Promise<Set<string>> {
  return new Set((await tx.discoverShelf.findMany({ where: { retiredAt: { not: null } }, select: { id: true } })).map((shelf) => shelf.id));
}

async function logShelf(tx: Db, before: DiscoverItem, after: DiscoverItem, level: 'maker' | 'lock' | 'auto', actorId: string | null): Promise<void> {
  const retired = await retiredIds(tx);
  const from = resolveShelf(before, retired);
  const to = resolveShelf(after, retired);
  await tx.discoverEvent.create({ data: { itemId: after.id, kind: level === 'lock' ? 'lock' : 'shelf', actorId, data: { level, from: from.shelfId, to: to.shelfId, source: to.source } } });
}

/**
 * The maker sets "On Discover" and/or the shelf, for an item that is theirs (the caller has already checked that). Turning it on sends
 * nothing anywhere: it makes the version that is published now a candidate, and it waits as Checking until a check answers. Moving
 * between shelves never republishes, never undoes a check and never restarts D13: only the shelf columns change.
 */
export async function setOnDiscover(ref: ItemRef, input: DiscoverInput, actorId: string, now: Date = new Date()): Promise<DiscoverStatus> {
  if (input.on === undefined && input.shelf === undefined) throw new DiscoverError('nothing_to_change', 422, 'Say whether it is on Discover, a shelf, or both.');
  await prisma.$transaction(async (tx) => {
    await lockSubject(tx, ref);
    const item = await ensureItem(tx, ref, now);
    if (input.shelf !== undefined) {
      const choice: { makerShelfState: ChoiceState; makerShelfId: string | null } =
        input.shelf === 'auto' ? { makerShelfState: 'unanswered', makerShelfId: null } : input.shelf === 'none' ? { makerShelfState: 'none', makerShelfId: null } : { makerShelfState: 'shelf', makerShelfId: (await activeShelf(tx, input.shelf.shelfId)).id };
      const saved = await tx.discoverItem.update({ where: { id: item.id }, data: choice });
      await logShelf(tx, item, saved, 'maker', actorId);
    }
    if (input.on !== undefined && input.on !== item.onDiscover) {
      await tx.discoverItem.update({ where: { id: item.id }, data: { onDiscover: input.on } });
    }
    await reconcileDiscover(tx, ref, { now, actorId });
  });
  return discoverStatus(ref, now);
}

// ---- Universe's lock ----------------------------------------------------------------------------------------------

/** An admin lock on the shelf: it beats the maker's choice, and it says who set it. `shelfId: null` locks "None (New only)". */
export async function lockShelf(itemId: string, shelfId: string | null, adminId: string, now: Date = new Date()): Promise<void> {
  const found = await prisma.discoverItem.findUnique({ where: { id: itemId } });
  if (!found) throw new DiscoverError('not_found', 404, 'Not found.');
  await prisma.$transaction(async (tx) => {
    await lockSubject(tx, refOf(found));
    const item = await tx.discoverItem.findUnique({ where: { id: itemId } });
    if (!item) throw new DiscoverError('not_found', 404, 'Not found.');
    const data = shelfId === null ? { lockState: 'none', lockShelfId: null } : { lockState: 'shelf', lockShelfId: (await activeShelf(tx, shelfId)).id };
    const saved = await tx.discoverItem.update({ where: { id: itemId }, data: { ...data, lockedById: adminId, lockedAt: now } });
    await logShelf(tx, item, saved, 'lock', adminId);
  });
}

/** Takes the lock away: the maker's choice (or the automatic one) decides again. */
export async function unlockShelf(itemId: string, adminId: string): Promise<void> {
  const found = await prisma.discoverItem.findUnique({ where: { id: itemId } });
  if (!found) throw new DiscoverError('not_found', 404, 'Not found.');
  await prisma.$transaction(async (tx) => {
    await lockSubject(tx, refOf(found));
    const item = await tx.discoverItem.findUnique({ where: { id: itemId } });
    if (!item) throw new DiscoverError('not_found', 404, 'Not found.');
    if (item.lockState === 'unlocked') return;
    const saved = await tx.discoverItem.update({ where: { id: itemId }, data: { lockState: 'unlocked', lockShelfId: null, lockedById: null, lockedAt: null } });
    await logShelf(tx, item, saved, 'lock', adminId);
  });
}

// ---- What the maker sees -------------------------------------------------------------------------------------------

export interface DiscoverStatus {
  /** The Discover item (null until the setting or the shelf was first set): what an admin lock names. */
  itemId: string | null;
  /** The maker's setting. */
  on: boolean;
  /**
   * off: the setting is off. not_listed: it is on but no version can be listed now (see `reason`). Otherwise the state of the listing of the
   * version that is published now.
   */
  state: 'off' | 'not_listed' | ListingState;
  /** The published version the state is about, when there is one. */
  version: number | null;
  reason: ({ code: ReasonCode; en: string; ar: string }) | null;
  shelf: {
    /** The shelf the item sits on now (null: New only, or unsure). */
    chosen: string | null;
    source: ShelfSource;
    maker: { state: ChoiceState; shelfId: string | null };
    auto: string | null;
    lock: { state: 'shelf' | 'none'; shelfId: string | null; by: { id: string; name: string | null } | null; at: string | null } | null;
  };
}

export async function discoverStatus(ref: ItemRef, now: Date = new Date()): Promise<DiscoverStatus> {
  const item = await prisma.discoverItem.findUnique({ where: itemWhere(ref), include: { listings: true, lockedBy: { select: { id: true, name: true } } } });
  const retired = new Set((await prisma.discoverShelf.findMany({ where: { retiredAt: { not: null } }, select: { id: true } })).map((shelf) => shelf.id));
  const facts = item ?? { shelfAutoId: null, makerShelfState: 'unanswered', makerShelfId: null, lockState: 'unlocked', lockShelfId: null };
  const resolved = resolveShelf(facts, retired);
  const shelf: DiscoverStatus['shelf'] = {
    chosen: resolved.shelfId,
    source: resolved.source,
    maker: { state: facts.makerShelfState as ChoiceState, shelfId: facts.makerShelfId },
    auto: facts.shelfAutoId,
    lock: item && item.lockState !== 'unlocked' ? { state: item.lockState as 'shelf' | 'none', shelfId: item.lockShelfId, by: item.lockedBy ? { id: item.lockedBy.id, name: item.lockedBy.name } : null, at: item.lockedAt?.toISOString() ?? null } : null,
  };
  if (!item || !item.onDiscover) return { itemId: item?.id ?? null, on: false, state: 'off', version: null, reason: null, shelf };
  const candidate = await prisma.$transaction((tx) => candidateOf(tx, ref, now));
  if (candidate.version === null) return { itemId: item.id, on: true, state: 'not_listed', version: null, reason: reasonOf(candidate.whyNone), shelf };
  const listing = item.listings.find((one) => one.versionNumber === candidate.version);
  // Between a publish and its reconcile there is no gap (they share a transaction), so a missing listing only means "not yet looked at"
  if (!listing) return { itemId: item.id, on: true, state: 'checking', version: candidate.version, reason: null, shelf };
  return { itemId: item.id, on: true, state: listing.state as ListingState, version: candidate.version, reason: reasonOf(listing.reasonCode), shelf };
}

// ---- The check engine's side --------------------------------------------------------------------------------------

export type CheckOutcome =
  | { kind: 'pass'; /** The automatic shelf, when the check is sure of one. Never a Pick. */ shelfId?: string | null }
  | { kind: 'needs_changes'; reason: NeedsChangesReason }
  | { kind: 'cant_verify'; reason: CantVerifyReason };

export interface CheckRequest {
  listingId: string;
  /** Which life of this version's listing the check was asked for. */
  epoch: number;
  kind: ItemRef['kind'];
  /** The artifact's or template's id. */
  subjectId: string;
  version: number;
  queuedAt: Date | null;
}

/**
 * The listings waiting for a check, oldest first. This is the queue the check engine reads (a row in Checking IS the job: it carries the
 * version and the epoch to answer with). Reading it changes nothing.
 */
export async function listChecking(limit = 50): Promise<CheckRequest[]> {
  const rows = await prisma.discoverListing.findMany({
    where: { state: 'checking' },
    orderBy: [{ checkQueuedAt: 'asc' }, { id: 'asc' }],
    take: Math.max(1, Math.min(limit, 500)),
    select: { id: true, epoch: true, versionNumber: true, checkQueuedAt: true, item: { select: { artifactId: true, brickTemplateId: true } } },
  });
  return rows.map((row) => {
    const ref = refOf(row.item);
    return { listingId: row.id, epoch: row.epoch, kind: ref.kind, subjectId: ref.id, version: row.versionNumber, queuedAt: row.checkQueuedAt };
  });
}

export type Accepted = { accepted: true; state: ListingState } | { accepted: false; why: 'stale' };

/**
 * A check's answer. It lands only if it is still the answer to the question that is open: the listing is there, still Checking, for the same
 * epoch, and, after the item is read again in this very step, the version is still published, still On Discover and still permitted. Anything
 * else is dropped as stale (and the item is brought in line with what it allows, as every write does). A pass lists the version in New and may
 * set the automatic shelf; it never touches a Pick, the maker's choice or Universe's lock.
 */
export async function acceptCheckResult(input: { listingId: string; epoch: number; outcome: CheckOutcome }, now: Date = new Date()): Promise<Accepted> {
  const { outcome } = input;
  // Only fixed codes: a check can never write a sentence of its own into a maker's status
  if (outcome.kind === 'needs_changes' && !isNeedsChangesReason(outcome.reason)) throw new DiscoverError('invalid_reason', 422, 'That is not a reason Discover knows.');
  if (outcome.kind === 'cant_verify' && !isCantVerifyReason(outcome.reason)) throw new DiscoverError('invalid_reason', 422, 'That is not a reason Discover knows.');
  const found = await prisma.discoverListing.findUnique({ where: { id: input.listingId }, select: { item: { select: { artifactId: true, brickTemplateId: true } } } });
  if (!found) return { accepted: false, why: 'stale' };
  const ref = refOf(found.item);
  return prisma.$transaction(async (tx) => {
    await reconcileDiscover(tx, ref, { now });
    const listing = await tx.discoverListing.findUnique({ where: { id: input.listingId } });
    if (!listing || listing.state !== 'checking' || listing.epoch !== input.epoch) return { accepted: false as const, why: 'stale' as const };
    const item = await tx.discoverItem.findUniqueOrThrow({ where: { id: listing.itemId } });
    if (outcome.kind === 'pass') {
      if (outcome.shelfId) await activeShelf(tx, outcome.shelfId);
      await tx.discoverListing.update({ where: { id: listing.id }, data: { state: 'on_discover', reasonCode: null, checkQueuedAt: null, listedAt: now } });
      if (outcome.shelfId !== undefined) {
        const saved = await tx.discoverItem.update({ where: { id: item.id }, data: { shelfAutoId: outcome.shelfId ?? null } });
        await logShelf(tx, item, saved, 'auto', null);
      }
      await logListing(tx, item, listing, 'checking', 'on_discover', null, null);
      return { accepted: true as const, state: 'on_discover' as const };
    }
    const state: ListingState = outcome.kind;
    await tx.discoverListing.update({ where: { id: listing.id }, data: { state, reasonCode: outcome.reason, checkQueuedAt: null, listedAt: null } });
    await logListing(tx, item, listing, 'checking', state, outcome.reason, null);
    return { accepted: true as const, state };
  });
}

/**
 * "We could not verify it yet" back to Checking: for the engine to ask again once it can (a route came back, coverage was added). Same
 * version, new epoch, so an answer to the earlier question can never land. Only a listing that cannot be verified moves; a listing that
 * needs changes waits for a new version, as the maker is told.
 */
export async function recheckListing(listingId: string, now: Date = new Date()): Promise<boolean> {
  const found = await prisma.discoverListing.findUnique({ where: { id: listingId }, select: { item: { select: { artifactId: true, brickTemplateId: true } } } });
  if (!found) return false;
  const ref = refOf(found.item);
  return prisma.$transaction(async (tx) => {
    await reconcileDiscover(tx, ref, { now });
    const listing = await tx.discoverListing.findUnique({ where: { id: listingId } });
    if (!listing || listing.state !== 'cant_verify') return false;
    const item = await tx.discoverItem.findUniqueOrThrow({ where: { id: listing.itemId } });
    const next = await tx.discoverListing.update({ where: { id: listing.id }, data: { state: 'checking', reasonCode: null, epoch: { increment: 1 }, checkQueuedAt: now, listedAt: null } });
    await tx.discoverItem.update({ where: { id: item.id }, data: { shelfAutoId: null } });
    await logListing(tx, item, next, 'cant_verify', 'checking', null, null);
    return true;
  });
}

// ---- Lists ---------------------------------------------------------------------------------------------------------

export interface ListedItem {
  listingId: string;
  kind: ItemRef['kind'];
  subjectId: string;
  version: number;
  listedAt: Date;
  /** The shelf it sits on, or null: shown in New only. */
  shelfId: string | null;
}

export interface ListOptions {
  /** A shelf id, or "new" for everything that is On Discover, newest first. */
  shelf: string;
  limit?: number;
  /** Where the last page ended. */
  after?: { listedAt: Date; listingId: string } | null;
}

/**
 * What is On Discover, newest first, for New or for one shelf. The item is read AGAIN here: a listing is shown only while its version is the
 * published one, the setting is on, and the item is open (an artifact: owned by a person, open by link or Public, its version there, not run
 * out; a template: shared with everyone, not stopped, its Brick not deleted, its current version). So a listing that ever outlived the step
 * that should have taken it off is still never shown. A retired shelf lists nothing; its items are in New.
 */
export async function listOnDiscover(options: ListOptions, now: Date = new Date()): Promise<{ items: ListedItem[]; next: { listedAt: Date; listingId: string } | null }> {
  const limit = Math.max(1, Math.min(options.limit ?? 24, 100));
  const onShelf = options.shelf === 'new' ? Prisma.empty : Prisma.sql`AND sh."id" = ${options.shelf}`;
  const after = options.after ? Prisma.sql`AND (l."listed_at", l."id") < (${options.after.listedAt}, ${options.after.listingId})` : Prisma.empty;
  const rows = await prisma.$queryRaw<Array<{ listing_id: string; artifact_id: string | null; brick_template_id: string | null; version_number: number; listed_at: Date; shelf_id: string | null }>>(Prisma.sql`
    SELECT l."id" AS listing_id, i."artifact_id", i."brick_template_id", l."version_number", l."listed_at", sh."id" AS shelf_id
    FROM "discover_listings" l
    JOIN "discover_items" i ON i."id" = l."item_id" AND i."on_discover"
    LEFT JOIN "artifacts" a ON a."id" = i."artifact_id"
    LEFT JOIN "brick_templates" t ON t."id" = i."brick_template_id"
    LEFT JOIN "bots" b ON b."id" = t."bot_id"
    LEFT JOIN "discover_shelves" sh ON sh."id" = ${CHOSEN_SHELF_SQL} AND sh."retired_at" IS NULL
    WHERE l."state" = 'on_discover' AND l."listed_at" IS NOT NULL
      AND (
        (a."id" IS NOT NULL AND a."owner_id" IS NOT NULL AND a."open_scope" IN ('link', 'public') AND a."published_version" = l."version_number"
          AND (a."expires_at" IS NULL OR a."expires_at" > ${now})
          AND EXISTS (SELECT 1 FROM "artifact_versions" v WHERE v."artifact_id" = a."id" AND v."number" = l."version_number"))
        OR (t."id" IS NOT NULL AND t."stopped_at" IS NULL AND t."audience" = 'everyone' AND t."current_version" = l."version_number" AND b."deleted_at" IS NULL)
      )
      ${onShelf}
      ${after}
    ORDER BY l."listed_at" DESC, l."id" DESC
    LIMIT ${limit + 1}`);
  const page = rows.slice(0, limit);
  const items: ListedItem[] = page.map((row) => ({
    listingId: row.listing_id,
    kind: row.artifact_id ? 'artifact' : 'brick_template',
    subjectId: (row.artifact_id ?? row.brick_template_id) as string,
    version: row.version_number,
    listedAt: row.listed_at,
    shelfId: row.shelf_id,
  }));
  const last = page[page.length - 1];
  return { items, next: rows.length > limit && last ? { listedAt: last.listed_at, listingId: last.listing_id } : null };
}
