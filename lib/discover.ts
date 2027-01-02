import { Prisma, type DiscoverItem, type DiscoverListing } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { MAX_TAGS, cleanTags, isTag } from '@/lib/discover-tags';
import {
  CHOSEN_SHELF_SQL,
  DiscoverError,
  activeShelf,
  assertShelfFits,
  resolveShelf,
  type ChoiceState,
  type ShelfSource,
  CHOSEN_SECOND_SQL,
  CHOSEN_TAGS_SQL,
  resolveSecond,
} from '@/lib/discover-shelves';
import {
  isCantVerifyReason,
  isNeedsChangesReason,
  reasonOf,
  type CantVerifyReason,
  type NeedsChangesReason,
  type OffReason,
  type ReasonCode, isUndecidedReason,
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

export const SCOPES_OPEN_BY_LINK = ['link', 'public'];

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
  /** The title Discover will show for that version: exactly what a check is asked about. Empty when there is no version. */
  title: string;
  /**
   * The maker is banned from everywhere now. A ban hides the item (the lists, the check queue, the status) and changes nothing else: the
   * listing, its approval and its place stay as they were, so lifting the ban brings it back as it was, whichever step ran meanwhile.
   */
  banned?: boolean;
}

/**
 * The version of this item that may be listed RIGHT NOW, read from the item itself (never from a listing):
 *  - an artifact: owned by a person (a guest's is never listed), open by link or Public, with a published version that still exists, not run out;
 *  - a Brick template: shared with everyone (not by link only, not stopped), its Brick not deleted, its current version.
 */
/**
 * A ban from everywhere (not from one world or universe) that is on now: the same row the Brick access check reads. Known behaviour, shared with
 * that check: deleting a universe sets its bans' universe to null, and such a ban then reads as "from everywhere".
 */
async function bannedEverywhere(tx: Db, userId: string, now: Date): Promise<boolean> {
  const ban = await tx.ban.findFirst({
    where: { isActive: true, userId, worldId: null, universeId: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
    select: { id: true },
  });
  return ban !== null;
}

/** The same rule as `bannedEverywhere`, for the SQL that lists and sweeps: true for a maker who is banned from everywhere now. */
export function bannedSql(userId: Prisma.Sql, now: Date): Prisma.Sql {
  return Prisma.sql`EXISTS (SELECT 1 FROM "bans" bn WHERE bn."user_id" = ${userId} AND bn."is_active" AND bn."world_id" IS NULL AND bn."universe_id" IS NULL AND (bn."expires_at" IS NULL OR bn."expires_at" > ${now}))`;
}

export async function candidateOf(tx: Db, ref: ItemRef, now: Date): Promise<Candidate> {
  if (ref.kind === 'artifact') {
    const artifact = await tx.artifact.findUnique({ where: { id: ref.id }, select: { ownerId: true, openScope: true, publishedVersion: true, publishedTitle: true, title: true, expiresAt: true } });
    if (!artifact) return { exists: false, version: null, whyNone: 'unavailable', title: '' };
    if (artifact.ownerId === null || (artifact.expiresAt && artifact.expiresAt <= now)) return { exists: true, version: null, whyNone: 'unavailable', title: '' };
    if (!SCOPES_OPEN_BY_LINK.includes(artifact.openScope)) return { exists: true, version: null, whyNone: 'access_narrowed', title: '' };
    if (artifact.publishedVersion === null) return { exists: true, version: null, whyNone: 'unpublished', title: '' };
    const there = await tx.artifactVersion.findUnique({ where: { artifactId_number: { artifactId: ref.id, number: artifact.publishedVersion } }, select: { id: true } });
    if (!there) return { exists: true, version: null, whyNone: 'unavailable', title: '' };
    // What visitors by link are shown is the title the artifact had when it was published, so that is what is checked
    return { exists: true, version: artifact.publishedVersion, whyNone: 'new_version', title: artifact.publishedTitle ?? artifact.title, banned: await bannedEverywhere(tx, artifact.ownerId, now) };
  }
  const template = await tx.brickTemplate.findUnique({ where: { id: ref.id }, select: { makerId: true, audience: true, stoppedAt: true, currentVersion: true, bot: { select: { deletedAt: true } } } });
  if (!template) return { exists: false, version: null, whyNone: 'unavailable', title: '' };
  if (template.bot.deletedAt) return { exists: true, version: null, whyNone: 'unavailable', title: '' };
  if (template.stoppedAt) return { exists: true, version: null, whyNone: 'unpublished', title: '' };
  if (template.audience !== 'everyone') return { exists: true, version: null, whyNone: 'access_narrowed', title: '' };
  // A shared version never changes, so its name is what is shown and what is checked
  const version = await tx.brickTemplateVersion.findUnique({ where: { templateId_number: { templateId: ref.id, number: template.currentVersion } }, select: { name: true } });
  if (!version) return { exists: true, version: null, whyNone: 'unavailable', title: '' };
  return { exists: true, version: template.currentVersion, whyNone: 'new_version', title: version.name, banned: await bannedEverywhere(tx, template.makerId, now) };
}

/** How far up a chain of copies is followed. A chain longer than this is held (it fails closed), never checked as if nothing held it. */
export const MAX_COPY_DEPTH = 100;

/** The most items one hold or release walks through (reads are paged to what is left of it). Lists never depend on it, and the sweep finishes what it left. */
export const reach = { max: 5000 };

/**
 * The ancestors a copy of this page records: the page's own list, then the page itself. A page made before the list was kept (or by an older
 * Orbit running beside this one) has an empty list and a copied_from_id: its chain is followed here, so a copy of it never starts with a gap.
 * At most one more than the limit is kept (that many means "too deep").
 */
export async function ancestorsFor(db: Pick<Db, 'artifact'>, page: { id: string; copiedFromId: string | null; copyAncestors: string[] }): Promise<string[]> {
  let list = page.copyAncestors;
  if (list.length === 0 && page.copiedFromId) {
    const nearestFirst: string[] = [];
    const seen = new Set<string>([page.id]);
    let next: string | null = page.copiedFromId;
    while (next && !seen.has(next) && nearestFirst.length <= MAX_COPY_DEPTH) {
      nearestFirst.push(next);
      seen.add(next);
      const row: { copiedFromId: string | null; copyAncestors: string[] } | null = await db.artifact.findUnique({ where: { id: next }, select: { copiedFromId: true, copyAncestors: true } });
      if (row && row.copyAncestors.length > 0) {
        nearestFirst.push(...[...row.copyAncestors].reverse());
        break;
      }
      next = row?.copiedFromId ?? null;
    }
    list = nearestFirst.reverse();
  }
  return [...list, page.id].slice(-(MAX_COPY_DEPTH + 1));
}

/**
 * The ancestors a copy of this page records, read from ONE consistent state: the page's row is held (shared) and read again here, so a delete of
 * the page it was copied from (which repairs this page's own list in the same step) is either seen whole or waits for the copy to be saved. Called
 * with a stale copy of the row, the walk could find the page above already gone and record a chain with a gap. Null when the page is gone.
 * Must run in the transaction that saves the copy.
 */
export async function ancestorsOfLocked(tx: Db, pageId: string): Promise<string[] | null> {
  await tx.$queryRaw`SELECT 1 FROM "artifacts" WHERE "id" = ${pageId} FOR SHARE`;
  const page = await tx.artifact.findUnique({ where: { id: pageId }, select: { id: true, copiedFromId: true, copyAncestors: true } });
  return page ? ancestorsFor(tx, page) : null;
}

interface ReachingHold {
  kind: string;
  key: string;
  sourceId: string;
  reason: string;
  /** Set when Universe released it. A released row holds nothing; it only says that an approval older than this is asked again. */
  releasedAt: Date | null;
  /** Where the release stands in the release clock (discover_clock): an approval or a question asked at an earlier tick is asked again. */
  releasedGen: number | null;
}

/** What reaches an item: the rows that hold it now, the rows that did and were released (see staleSql), and whether a chain is too deep. */
interface Reaching {
  rows: ReachingHold[];
  released: ReachingHold[];
  tooDeep: boolean;
}

/**
 * The holds that reach this item from another one, read from `discover_holds`: a page is held when any page it was copied from (any depth) is,
 * a template when its version has the same content as a held template's. A copy or a re-share is a new item, so without this Universe's take-down
 * would be one copy away from undone; the rows outlive the item they were put on, so deleting the original frees nothing. Worked out live, so
 * releasing the original frees its copies. `tooDeep` is set when a chain of copies is longer than MAX_COPY_DEPTH.
 */
async function reachingHolds(tx: Db, ref: ItemRef): Promise<Reaching> {
  if (ref.kind === 'artifact') {
    // Every page it descends from: the list kept when it was made (it survives a page in between being deleted) and, for copies made before
    // that was kept, the chain followed one page at a time. A chain longer than the limit, or one that comes back to itself, is held.
    const own = await tx.artifact.findUnique({ where: { id: ref.id }, select: { copiedFromId: true, copyAncestors: true } });
    const ids = new Set<string>(own?.copyAncestors ?? []);
    const seen = new Set<string>([ref.id]);
    let tooDeep = ids.size > MAX_COPY_DEPTH;
    let next = own?.copiedFromId ?? null;
    for (let depth = 0; next && !tooDeep; depth++) {
      // The original may be gone (copied_from_id has no foreign key): its id is still asked about
      if (seen.has(next) || depth >= MAX_COPY_DEPTH) {
        tooDeep = true;
        break;
      }
      seen.add(next);
      ids.add(next);
      // A page in the chain that has its own list (made by this release) carries the rest of the way
      const row: { copiedFromId: string | null; copyAncestors: string[] } | null = await tx.artifact.findUnique({ where: { id: next }, select: { copiedFromId: true, copyAncestors: true } });
      row?.copyAncestors.forEach((id) => ids.add(id));
      if (ids.size > MAX_COPY_DEPTH) tooDeep = true;
      next = row?.copiedFromId ?? null;
    }
    const found = ids.size ? await tx.discoverHold.findMany({ where: { kind: 'artifact', key: { in: [...ids] } } }) : [];
    return { ...partition(found), tooDeep };
  }
  const template = await tx.brickTemplate.findUnique({ where: { id: ref.id }, select: { currentVersion: true } });
  const version = template ? await tx.brickTemplateVersion.findUnique({ where: { templateId_number: { templateId: ref.id, number: template.currentVersion } }, select: { contentHash: true } }) : null;
  if (!version) return { rows: [], released: [], tooDeep: false };
  return { ...partition(await tx.discoverHold.findMany({ where: { kind: 'content', key: version.contentHash, sourceId: { not: ref.id } } })), tooDeep: false };
}

function partition(found: ReachingHold[]): { rows: ReachingHold[]; released: ReachingHold[] } {
  return { rows: found.filter((row) => row.releasedAt === null), released: found.filter((row) => row.releasedAt !== null) };
}

function heldBy({ rows, tooDeep }: Reaching): NeedsChangesReason | null {
  // More than one hold can reach an item with different reasons: the same one is always chosen (the lowest source, then kind and key), not the
  // one the database happens to return first
  const reason = [...rows]
    .sort((a, b) => (a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((row) => row.reason)
    .find(isNeedsChangesReason);
  return reason ?? (tooDeep ? 'policy' : null);
}

/**
 * The release clock: one number that moves forward by one, inside the transaction of every release of a hold (releaseHold), after the rows of that
 * hold are taken. Every approval and every question is stamped with the tick that was read right after the step took its item's lock (askedGen),
 * before anything else was read; a released row carries the tick of its release (releasedGen). So the order of a release and an approval is a
 * fact of the database, not a comparison of two clocks that can tie to the millisecond or run apart: an approval is older than a release exactly
 * when its tick is lower. A tick read before a release that commits later is lower than it, so such an approval is never taken for a later one.
 */
async function readClock(tx: Db): Promise<number> {
  const rows = await tx.$queryRaw<Array<{ value: number }>>`SELECT COALESCE((SELECT "value" FROM "discover_clock" WHERE "id" = 'release'), 1) AS "value"`;
  return Number(rows[0]?.value ?? 1);
}

/**
 * The publication counter of the subject (discover_gates, moved by database triggers whenever a publication ends or changes, whatever code wrote
 * it: an older Orbit that unpublishes and publishes the same version, narrows a page and widens it, stops a template and shares it again, deletes a
 * Brick and undoes it). A template has two: its own and its Brick's. Read BEFORE anything of the subject's state is read, so a step never stamps the
 * counter of a state it did not see: an interruption that commits between the two reads leaves the listing older than the counter, never newer.
 */
async function readGate(tx: Db, ref: ItemRef): Promise<number> {
  const rows =
    ref.kind === 'artifact'
      ? await tx.$queryRaw<Array<{ value: number }>>`SELECT COALESCE((SELECT "gen" FROM "discover_gates" WHERE "kind" = 'artifact' AND "subject_id" = ${ref.id}), 0) AS "value"`
      : await tx.$queryRaw<Array<{ value: number }>>`SELECT COALESCE((SELECT "gen" FROM "discover_gates" WHERE "kind" = 'brick_template' AND "subject_id" = ${ref.id}), 0)
          + COALESCE((SELECT g."gen" FROM "discover_gates" g JOIN "brick_templates" t ON t."bot_id" = g."subject_id" WHERE g."kind" = 'bot' AND t."id" = ${ref.id}), 0) AS "value"`;
  return Number(rows[0]?.value ?? 0);
}

/**
 * Holds the publication of the subject still until this step commits: the rows an older Orbit changes to end or restore a publication (the artifact's, or the template's and
 * its Brick's) are taken for share, so such a write waits for this step (and, once it has committed, moves the counter and is seen by the next step). A step that decides on the
 * state of a publication and writes the decision (an answer, a new question) takes this FIRST, before the item's own lock: a writer takes the row and then the item's lock, so
 * everyone takes them in that order and none waits for the other for good (a template: the Brick's row, then the template's, as a Brick's delete does). Nothing is read or written by it.
 */
async function lockPublication(tx: Db, ref: ItemRef): Promise<void> {
  if (ref.kind === 'artifact') {
    await tx.$queryRaw`SELECT 1 AS "one" FROM "artifacts" WHERE "id" = ${ref.id} FOR SHARE`;
    return;
  }
  // The Brick's row first, then the template's, in two statements: a Brick's delete (this code's and an older Orbit's) updates the Brick and then the template, and the order of two row locks
  // taken by one joined statement is the planner's to choose
  await tx.$queryRaw`SELECT 1 AS "one" FROM "bots" WHERE "id" = (SELECT "bot_id" FROM "brick_templates" WHERE "id" = ${ref.id}) FOR SHARE`;
  await tx.$queryRaw`SELECT 1 AS "one" FROM "brick_templates" WHERE "id" = ${ref.id} FOR SHARE`;
}

/**
 * Hold items still while something else reads them and then writes what it read (a collection that selects listings): the publication rows
 * FOR SHARE first, then the items' locks, the order every writer of a listing uses (and never an item's lock while a publication row is still
 * to be waited for). Until the caller's transaction ends, no publication change and no listing step for these items can commit, so what was
 * read is still true when the write lands. The refs are taken in one sorted order. Held in the caller's transaction.
 */
export async function lockForSelection(tx: Db, refs: ItemRef[]): Promise<void> {
  const sorted = [...refs].sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`));
  for (const ref of sorted) await lockPublication(tx, ref);
  for (const ref of sorted) await lockSubject(tx, ref);
}

/** The tick the question the listing asks (or the approval it carries) belongs to: the clock when it was asked, never lower than a release it saw. */
function askedAtTick(clock: number, released: ReachingHold[]): number {
  return Math.max(clock, ...released.map((row) => row.releasedGen ?? 1));
}

type Approval = Pick<DiscoverListing, 'state' | 'askedGen'>;

/**
 * The release of a hold that reached this item, when that release came AFTER the approval or the question this listing carries (a listing that
 * is On Discover or Checking; nothing else has an approval a release can make old): the approval was given (or the check asked) while the hold
 * was on and nobody brought the item in line (a step that failed, a hold on more copies than one step walks through), so it is not one that
 * came after the release. The highest such release tick, or null when there is none. An approval given after the release stands; so does a
 * verdict. Strictly later: the check this very release starts carries the tick of the release itself and must not be found stale by it. A
 * released row with no tick (written by something that does not know the clock) counts as the first release.
 */
function releasedAfter(listing: Approval, released: ReachingHold[]): number | null {
  if (listing.state !== 'on_discover' && listing.state !== 'checking') return null;
  const since = listing.askedGen ?? 0;
  const later = released.map((row) => row.releasedGen ?? 1).filter((gen) => gen > since);
  return later.length > 0 ? Math.max(...later) : null;
}

/** One tick forward (see readClock). Takes the clock row for update until the step commits. */
async function tickClock(tx: Db): Promise<number> {
  const rows = await tx.$queryRaw<Array<{ value: number }>>`INSERT INTO "discover_clock" ("id", "value") VALUES ('release', 2) ON CONFLICT ("id") DO UPDATE SET "value" = "discover_clock"."value" + 1 RETURNING "value"`;
  return Number(rows[0].value);
}

/** A check asked for at the clock tick `tick` and the publication counter `gate` for the listing's next epoch: when it is due (a version that keeps coming back waits) and what it belongs to. */
function asked(now: Date, epoch: number, tick: number, gate: number): { askedGen: number; gateGen: number; checkQueuedAt: Date } {
  return { askedGen: tick, gateGen: gate, checkQueuedAt: new Date(now.getTime() + recheckDelayMs(epoch)) };
}

/**
 * Takes the rows of the holds that came from these sources (not released), for update, in ONE statement and a fixed order, and waits for whoever holds them. The
 * release takes them BEFORE it marks them: a step that passes a hold on under another page (retireDiscoverOf, which holds them for share) either
 * finishes first, so the release's own statement (a new one: it sees what that step wrote) marks its rows too, or comes after, finds them
 * released and writes nothing.
 */
async function lockHoldRows(tx: Db, sourceIds: string[]): Promise<void> {
  if (sourceIds.length === 0) return;
  // One statement, one order (source, kind, key): the same as the share lock of retireDiscoverOf, so two steps that take rows of the same
  // sources from different directions wait for each other in a line and never in a circle
  await tx.$queryRaw`SELECT 1 FROM "discover_holds" WHERE "source_id" = ANY(${[...new Set(sourceIds)]}) AND "released_at" IS NULL ORDER BY "source_id", "kind", "key" FOR UPDATE`;
}

/** Remembers Universe's hold on this item where copies and same-content Bricks will find it (idempotent; a hold that was released is on again). */
async function rememberHold(tx: Db, ref: ItemRef, reason: NeedsChangesReason): Promise<void> {
  // The rows of this source are taken first, in ONE statement and the order every other step takes them in (lockHoldRows): the upsert below locks
  // the page's own row and the update after it every other live row of the source, and a copy that is deleted at the same moment takes all of
  // them for share in that order, so without this two steps could each wait for a row the other holds
  await lockHoldRows(tx, [ref.id]);
  const keys =
    ref.kind === 'artifact'
      ? [{ kind: 'artifact', key: ref.id }]
      : (await tx.brickTemplateVersion.findMany({ where: { templateId: ref.id }, select: { contentHash: true } })).map((row) => ({ kind: 'content', key: row.contentHash }));
  for (const one of keys) {
    await tx.discoverHold.upsert({ where: { kind_key_sourceId: { kind: one.kind, key: one.key, sourceId: ref.id } }, create: { ...one, sourceId: ref.id, reason }, update: { reason, releasedAt: null, releasedGen: null } });
  }
  // What was passed on under this source (the rows a deleted copy of this page left, retireDiscoverOf) carries the reason this hold has now: an
  // admin who changes it must not leave a copy that was deleted meanwhile with the old one
  await tx.discoverHold.updateMany({ where: { sourceId: ref.id, releasedAt: null, reason: { not: reason } }, data: { reason } });
}

/**
 * Every page with an item that descends from this page id (the page itself may be gone): the ones that list it among their ancestors and, for
 * copies made before that was kept, the ones found one level at a time through copied_from_id. Every read is limited to what is left of
 * reach.max, so a page with a huge number of copies is walked only so far (the lists check every hold themselves, so none is ever listed, and the sweep (reconcileMissing) brings the rest in line, whichever way the hold went).
 */
async function descendantsOf(tx: Db, id: string): Promise<ItemRef[]> {
  const found = new Map<string, ItemRef>();
  let budget = reach.max;
  // Pages that list it among their ancestors (with or without an item: a copy made by an older Orbit from one of them has no list of its own and
  // is found through copied_from_id from there)
  const heirs = await tx.artifact.findMany({ where: { copyAncestors: { has: id } }, select: { id: true, discover: { select: { id: true } } }, orderBy: { id: 'asc' }, take: budget });
  heirs.filter((heir) => heir.discover).forEach((heir) => found.set(heir.id, { kind: 'artifact', id: heir.id }));
  budget -= heirs.length;
  let level = [id, ...heirs.map((heir) => heir.id)];
  const seen = new Set(level);
  for (let depth = 0; depth <= MAX_COPY_DEPTH && level.length > 0 && budget > 0; depth++) {
    const copies = await tx.artifact.findMany({ where: { copiedFromId: { in: level } }, select: { id: true, discover: { select: { id: true } } }, orderBy: { id: 'asc' }, take: budget });
    budget -= copies.length;
    copies.filter((copy) => copy.discover && !seen.has(copy.id)).forEach((copy) => found.set(copy.id, { kind: 'artifact', id: copy.id }));
    // A copy without an item of its own may still have copies that do: walk through it too
    level = copies.map((copy) => copy.id).filter((one) => !seen.has(one));
    level.forEach((one) => seen.add(one));
  }
  found.delete(id);
  return [...found.values()].slice(0, reach.max);
}

async function templatesWithContent(tx: Db, hashes: string[], exceptId: string | null): Promise<ItemRef[]> {
  if (hashes.length === 0) return [];
  const same = await tx.brickTemplate.findMany({
    where: { ...(exceptId ? { id: { not: exceptId } } : {}), discover: { isNot: null }, versions: { some: { contentHash: { in: hashes } } } },
    select: { id: true },
    orderBy: { id: 'asc' },
    take: reach.max,
  });
  return same.map((one): ItemRef => ({ kind: 'brick_template', id: one.id }));
}

/** The items a hold (or its release) reaches: copies of a page at any depth, and templates with the same content as one of the item's versions. */
async function reachedBy(tx: Db, ref: ItemRef): Promise<ItemRef[]> {
  if (ref.kind === 'artifact') return descendantsOf(tx, ref.id);
  const hashes = (await tx.brickTemplateVersion.findMany({ where: { templateId: ref.id }, select: { contentHash: true } })).map((row) => row.contentHash);
  return templatesWithContent(tx, hashes, ref.id);
}

/** The items a hold row that has just been removed reached, for a hold whose item no longer exists. */
async function reachedByRow(tx: Db, row: { kind: string; key: string }): Promise<ItemRef[]> {
  return row.kind === 'artifact' ? descendantsOf(tx, row.key) : templatesWithContent(tx, [row.key], null);
}

/**
 * After a hold or a release: each item it reaches is brought in line in a step of its own (never two item locks at once). One that fails does not
 * stop the others; the failure is raised at the end so the caller knows to ask again (a hold and a release can both be repeated). Lists never
 * depend on this: they check every hold themselves (listOnDiscover).
 */
async function reachOthers(ref: ItemRef, now: Date, adminId: string | null, rows: Array<{ kind: string; key: string }> = []): Promise<void> {
  const others = await prisma.$transaction(async (tx) => {
    const all = [...(await reachedBy(tx, ref))];
    for (const row of rows) all.push(...(await reachedByRow(tx, row)));
    return all;
  });
  await reconcileEach(others, now, adminId);
}

/** Each item in a step of its own; one that fails does not stop the others, and the failure is raised at the end. */
async function reconcileEach(others: ItemRef[], now: Date, adminId: string | null): Promise<void> {
  let failed: unknown = null;
  const seen = new Set<string>();
  for (const other of others) {
    if (seen.has(other.id)) continue;
    seen.add(other.id);
    try {
      await prisma.$transaction((tx) => reconcileDiscover(tx, other, { now, actorId: adminId }));
    } catch (error) {
      failed = error;
    }
  }
  if (failed) throw failed;
}

/**
 * For a template that was shared again while Universe's hold is on it: its new version's content is held too, so the templates that have that
 * content as their current version are brought in line now (each in a step of its own), and not only when somebody reads their status. The row
 * that holds the content is written in the share's own step, and it outlives a release (releasedAt), so whatever happens before this runs (the
 * hold released meanwhile, this failing) the templates that were approved before are asked again, never listed on that approval; the ones
 * approved after the release stand. A failure is raised; the sweep finishes the job in any case.
 */
export async function reachFromHold(contentHash: string, exceptId: string, now: Date = new Date()): Promise<void> {
  const others = await prisma.$transaction((tx) => templatesWithContent(tx, [contentHash], exceptId));
  await reconcileEach(others, now, null);
}

// ---- The one place that writes listings -----------------------------------------------------------------------------

async function logListing(tx: Db, item: Pick<DiscoverItem, 'id'>, listing: Pick<DiscoverListing, 'id' | 'versionNumber' | 'epoch'>, from: string | null, to: ListingState, reason: ReasonCode | null, actorId: string | null): Promise<void> {
  await tx.discoverEvent.create({ data: { itemId: item.id, listingId: listing.id, kind: 'listing', actorId, data: { version: listing.versionNumber, epoch: listing.epoch, from, to, reason } } });
}

/**
 * How long a version that keeps coming back waits before the check engine may be asked again: nothing for the first two asks, then
 * 1, 2, 4 ... minutes, at most a day. Turning the setting off and on, or unpublishing and publishing, can never buy checks faster than this.
 */
export function recheckDelayMs(epoch: number): number {
  if (epoch <= 2) return 0;
  return Math.min(2 ** (epoch - 3), 24 * 60) * 60_000;
}

/**
 * Makes the item's listings match what the item allows now. Safe to call again and again. Must run in the transaction that changed the item,
 * so the change and the listing move together. Does nothing for an item nobody ever set "On Discover" for (it has no row).
 *
 *  - Every listing that is not off and is not for the candidate version goes off, with the reason: "owner_off" when the setting is off,
 *    "new_version" when another version is published now, or why there is no candidate.
 *  - When the setting is on and there is a candidate:
 *      · no listing yet: it starts Checking;
 *      · an OFF listing (a rollback, a re-widened audience, the setting turned off and on): it starts Checking again with a new epoch, so
 *        nothing asked of its earlier life can land on it, and with a growing wait (recheckDelayMs). EXCEPT when it holds a "needs changes"
 *        verdict for the same title: that verdict comes back as it was and nothing is asked again (only a new version, a changed title or
 *        Universe lifts it);
 *      · the title Discover shows changed under the same version number (it was published again after a rename): a new check of what is
 *        shown now, whatever state the listing was in;
 *      · Universe's hold on the item (holdListing): the published version is held as "needs changes" whatever changed, and is never asked
 *        of the check engine, until releaseHold;
 *      · otherwise (checking, on Discover, needs changes, cannot be verified) it is left as it is.
 *  - A listing entering Checking clears the automatic shelf (it is worked out again); the maker's and Universe's choices stay.
 */
export async function reconcileDiscover(tx: Db, ref: ItemRef, options: { wordsChanged?: number; now?: Date; actorId?: string | null; keepReviews?: boolean } = {}): Promise<void> {
  await bringInLine(tx, ref, options);
  if (options.keepReviews) return;
  const item = await tx.discoverItem.findUnique({ where: itemWhere(ref), select: { id: true } });
  if (item) await closeSupersededReviews(tx, item.id, options.now ?? new Date());
}

/**
 * A request to look at a check's "no" is over once that "no" is not the answer there is any more (see refusalRevision): the page was taken off
 * Discover or unpublished, it is being checked again (a new version or title), or it was decided. Nobody has to answer it.
 */
async function closeSupersededReviews(tx: Db, itemId: string, now: Date): Promise<void> {
  const open = await tx.discoverCase.findMany({ where: { itemId, closedAt: null, heldRev: { startsWith: 'check:' } }, select: { number: true, heldRev: true } });
  if (!open.length) return;
  const refused = (await tx.discoverListing.findMany({ where: { itemId } })).filter(isRefused).flatMap((listing) => refusalForms(refusalRevision(listing)));
  const over = open.filter((found) => !refused.includes(found.heldRev as string)).map((found) => found.number);
  if (over.length) await tx.discoverCase.updateMany({ where: { number: { in: over }, closedAt: null }, data: { closedAt: now, nextAlertAt: null } });
}

async function bringInLine(tx: Db, ref: ItemRef, options: { wordsChanged?: number; now?: Date; actorId?: string | null }): Promise<void> {
  const actorId = options.actorId ?? null;
  await lockSubject(tx, ref);
  // The moment is taken when this step has the lock, not before waiting for it: every time it writes (a check asked for, an approval) is then
  // later than anything that was committed before it got here
  const now = options.now ?? new Date();
  // The release clock is read first, before any state: a release that commits after this read carries a higher tick than anything stamped here
  const clock = await readClock(tx);
  const gate = await readGate(tx, ref);
  const item = await tx.discoverItem.findUnique({ where: itemWhere(ref), include: { listings: true } });
  if (!item) return;
  const candidate = await candidateOf(tx, ref, now);
  const desired = item.onDiscover ? candidate.version : null;
  const ownHold = item.universeHold && isNeedsChangesReason(item.universeHold) ? item.universeHold : null;
  // Universe's hold is remembered whatever the setting is: Off suppresses the check, never the hold (a new version shared while it is Off still counts)
  if (ownHold) await rememberHold(tx, ref, ownHold);
  const leaving: OffReason = !item.onDiscover ? 'owner_off' : candidate.version === null ? candidate.whyNone : 'new_version';
  for (const listing of item.listings) {
    if (listing.state === 'off' || listing.versionNumber === desired) continue;
    await tx.discoverListing.update({ where: { id: listing.id }, data: { state: 'off', reasonCode: leaving, checkQueuedAt: null, askedGen: null, listedAt: null } });
    await logListing(tx, item, listing, listing.state, 'off', leaving, actorId);
  }
  // The answer about the old line is no answer about this one, also while nothing of this version is on Discover: turning it on asks again
  if (options.wordsChanged !== undefined && options.wordsChanged !== desired) {
    await tx.discoverListing.updateMany({ where: { itemId: item.id, versionNumber: options.wordsChanged, heldReason: { not: null } }, data: { heldReason: null } });
  }
  if (desired === null) return;
  const found = item.listings.find((listing) => listing.versionNumber === desired);
  // A listing whose counter differs from the subject's went through an end of its publication that nothing here saw (an older Orbit, see readGate):
  // it is treated as an Off listing (held back, or asked again with a new epoch) and carries this counter from now on
  const interrupted = !!found && found.state !== 'off' && found.gateGen !== gate;
  // An edited public line follows exactly the same path as a changed published title.
  const previous = found && options.wordsChanged === desired ? { ...found, shownTitle: '' } : found;
  const current = previous && interrupted ? { ...previous, state: 'off' } : previous;
  let started: DiscoverListing | null = null;
  const reaching = ownHold ? null : await reachingHolds(tx, ref);
  // What this step asks is stamped with the clock it read, or with a release it can see that is newer (it committed between the two reads)
  const tick = askedAtTick(clock, reaching?.released ?? []);
  const hold = ownHold ?? (reaching ? heldBy(reaching) : null);
  // A question that would be asked while the maker is banned from everywhere is not asked: the listing goes off ("unavailable", its wait not started), and the first step after the ban ends (the sweep finds a version
  // with no live listing then) asks it, with the epoch and the wait it would have had. A listing that is off already stays as it is. Live holds are applied before this, and verdicts a hold covered are restored before it.
  // `forget`: the title changed, so the verdict of the old title (a needs-changes answer kept in `held_reason`) is no longer the answer for this page, and is forgotten even when the listing is off already: if the title
  // comes back after the ban, the page is asked again instead of getting the old verdict back without a question
  const defer = async (listing: DiscoverListing, forget: boolean = false): Promise<void> => {
    if (listing.state === 'off') {
      if (forget && listing.heldReason) await tx.discoverListing.update({ where: { id: listing.id }, data: { heldReason: null } });
      return;
    }
    await tx.discoverListing.update({ where: { id: listing.id }, data: { state: 'off', reasonCode: 'unavailable', checkQueuedAt: null, askedGen: null, listedAt: null, gateGen: gate, ...(forget ? { heldReason: null } : {}) } });
    await logListing(tx, item, listing, listing.state, 'off', 'unavailable', actorId);
  };
  if (!hold && found && interrupted && candidate.banned && (found.state === 'on_discover' || found.state === 'checking' || found.state === 'cant_verify')) {
    // The maker is banned from everywhere, and the approval (or the question) belongs to a publication that was ended and restored by something that did not tell Discover: it
    // is not an approval any more, and the new question waits until the ban ends (a ban starts nothing; the sweep asks it when the ban is over, as for any off version).
    // An approval that was not interrupted is left alone: a ban hides it and clears nothing. A hold that reaches the item comes first (below): a held listing is held, and only the check that would be asked during the ban waits
    await tx.discoverListing.update({ where: { id: found.id }, data: { state: 'off', reasonCode: 'unavailable', checkQueuedAt: null, askedGen: null, listedAt: null, gateGen: gate } });
    await logListing(tx, item, found, found.state, 'off', 'unavailable', actorId);
    return;
  }
  if (found && interrupted) await tx.discoverListing.update({ where: { id: found.id }, data: { gateGen: gate } });
  if (hold) {
    // Universe took this item off (or a page it was copied from, or a template with the same content): whatever is published now (a new
    // version, a renamed title, the setting turned off and on) is held, and nothing is asked of the check engine, until Universe releases it.
    const reason = hold;
    if (!current) {
      const held = await tx.discoverListing.create({ data: { itemId: item.id, versionNumber: desired, state: 'needs_changes', reasonCode: reason, epoch: 1, shownTitle: candidate.title, gateGen: gate } });
      await logListing(tx, item, held, null, 'needs_changes', reason, actorId);
    } else {
      // A check's own verdict on this very title stays what it is under the hold (and comes back when the hold goes); one for another title
      // does not apply any more and is dropped
      const keepsVerdict = !!current.heldReason && current.shownTitle === candidate.title;
      // (an interrupted listing is treated as Off here, so what it was really is read from `found`: one that was already held for this reason stays as it is)
      if (found!.state !== 'needs_changes' || current.reasonCode !== reason || (!keepsVerdict && (current.shownTitle !== candidate.title || current.heldReason))) {
        const held = await tx.discoverListing.update({
          where: { id: current.id },
          data: {
            state: 'needs_changes',
            reasonCode: reason,
            epoch: current.epoch + 1,
            checkQueuedAt: null,
            askedGen: null,
            gateGen: gate,
            listedAt: null,
            ...(keepsVerdict ? {} : { shownTitle: candidate.title, heldReason: null }),
          },
        });
        await logListing(tx, item, held, found!.state, 'needs_changes', reason, actorId);
      }
    }
    return;
  }
  if (current && current.state === 'needs_changes' && current.heldReason && current.shownTitle === candidate.title && current.reasonCode !== current.heldReason) {
    // A hold that covered the check's own verdict has gone: the verdict is what it was (nothing is asked again)
    await tx.discoverListing.update({ where: { id: current.id }, data: { reasonCode: current.heldReason } });
  } else if (current && current.state === 'needs_changes' && !current.heldReason) {
    // Held by Universe's hold (a check's own verdict always carries held_reason) and no hold reaches it now: it is a new question
    if (candidate.banned) return defer(found!);
    const epoch = current.epoch + 1;
    started = await tx.discoverListing.update({
      where: { id: current.id },
      data: { state: 'checking', reasonCode: null, epoch, shownTitle: candidate.title, ...asked(now, epoch, tick, gate), listedAt: null },
    });
    await logListing(tx, item, started, 'needs_changes', 'checking', null, actorId);
  } else if (!current) {
    // A maker who is banned from everywhere has no listing made while the ban lasts (the sweep makes it when the ban ends)
    if (candidate.banned) return;
    started = await tx.discoverListing.create({ data: { itemId: item.id, versionNumber: desired, state: 'checking', epoch: 1, shownTitle: candidate.title, checkQueuedAt: now, askedGen: tick, gateGen: gate } });
    await logListing(tx, item, started, null, 'checking', null, actorId);
  } else if (current.state === 'off' && current.heldReason && current.shownTitle === candidate.title && isNeedsChangesReason(current.heldReason)) {
    // The same version with the same title that was held back: it comes back held, not as a new question (one that was held for this very reason
    // and only went through an end nobody saw has nothing to change: its counter is already written, and the log gets no line)
    if (interrupted && found!.state === 'needs_changes' && found!.reasonCode === current.heldReason) return;
    const held = await tx.discoverListing.update({ where: { id: current.id }, data: { state: 'needs_changes', reasonCode: current.heldReason, checkQueuedAt: null, askedGen: null, gateGen: gate, listedAt: null } });
    await logListing(tx, item, held, found!.state, 'needs_changes', current.heldReason, actorId);
  } else if (current.state === 'off' || current.shownTitle !== candidate.title) {
    // A title that changed under a ban asks nothing now either: the approval of the old title ends here and the new question waits for the ban to end
    if (candidate.banned) return defer(found!, current.shownTitle !== candidate.title);
    const epoch = current.epoch + 1;
    started = await tx.discoverListing.update({
      where: { id: current.id },
      data: { state: 'checking', reasonCode: null, heldReason: null, epoch, shownTitle: candidate.title, ...asked(now, epoch, tick, gate), listedAt: null },
    });
    await logListing(tx, item, started, found!.state, 'checking', null, actorId);
  } else if (reaching && (current.state === 'on_discover' || current.state === 'checking')) {
    // A hold that reached this item was released after this approval was given (or this check asked for), and the step that should have
    // held it meanwhile did not run or did not finish: it is a new question, as if the hold had just been released
    if (releasedAfter(current, reaching.released) !== null) {
      if (candidate.banned) return defer(found!);
      const epoch = current.epoch + 1;
      started = await tx.discoverListing.update({
        where: { id: current.id },
        data: { state: 'checking', reasonCode: null, heldReason: null, epoch, ...asked(now, epoch, tick, gate), listedAt: null },
      });
      await logListing(tx, item, started, found!.state, 'checking', null, actorId);
    }
  }
  if (started) await tx.discoverItem.update({ where: { id: item.id }, data: { shelfAutoId: null, secondAutoId: null, autoTags: [] } });
}

/**
 * Called in the step that deletes an item: its listings are deleted with it (the database cascades), so first each one that was not off gets its
 * last line in the log ("off, unavailable"), and the setting's own end. The log is ids and codes only, and is kept: it has no link to the rows.
 * Any path that deletes an artifact or a template for good must call this first. Orbit has no such path for an account today (deleting a person
 * would cascade their items away without it), so whoever adds one calls it for each item the person made.
 */
export async function retireDiscoverOf(tx: Db, ref: ItemRef, now: Date): Promise<void> {
  await lockSubject(tx, ref);
  if (ref.kind === 'artifact') {
    // The copies this page has that were made without a list of ancestors (before it was kept, or by an older Orbit running beside this one) get
    // theirs now, while the page is still there to be followed: after it is gone nothing can link them to what it came from (its item or not)
    const page = await tx.artifact.findUnique({ where: { id: ref.id }, select: { id: true, copiedFromId: true, copyAncestors: true } });
    if (page) {
      const heirs = await tx.artifact.findMany({ where: { copiedFromId: ref.id }, select: { id: true, copyAncestors: true } });
      const bare = heirs.filter((heir) => heir.copyAncestors.length === 0).map((heir) => heir.id);
      if (bare.length > 0) await tx.artifact.updateMany({ where: { id: { in: bare } }, data: { copyAncestors: await ancestorsFor(tx, page) } });
    }
  }
  const item = await tx.discoverItem.findUnique({ where: itemWhere(ref), include: { listings: true } });
  // A page held by Universe, or held because it is a copy of one, leaves its hold behind: its own copies stay held after it is gone. What reached
  // it is passed on under the same sources, so releasing the original still frees the copies of this one. A copy in the middle of a chain has no item of its
  // own when nobody turned Discover on for it, and it passes the hold on all the same: a copy that an older Orbit saves after this page was read (it knows no list of ancestors) names this page and nothing
  // else, and the hold under this page's id is what reaches it from there
  if (ref.kind === 'artifact') {
    const own = item?.universeHold && isNeedsChangesReason(item.universeHold) ? item.universeHold : null;
    if (own) await rememberHold(tx, ref, own);
    const { rows: reaching, tooDeep } = await reachingHolds(tx, ref);
    // The sources of those holds are read AGAIN while their rows are held for share: a release of one of them (which locks that page, not this
    // one) that came between the read above and the write below has marked them by now, and a row written from the read would stay on for good
    // (nothing would ever release it). What is still on is passed on; what was released is not.
    // The reason is read there too: an admin who changed it meanwhile (holdListing on the source) must not leave this page's copies with the old one
    const sources = [...new Set(reaching.map((row) => row.sourceId))].sort();
    const current = new Map<string, string>();
    if (sources.length > 0) {
      const locked = await tx.$queryRaw<Array<{ kind: string; key: string; source_id: string; reason: string }>>`SELECT "kind", "key", "source_id", "reason" FROM "discover_holds" WHERE "source_id" = ANY(${sources}) AND "released_at" IS NULL ORDER BY "source_id", "kind", "key" FOR SHARE`;
      for (const row of locked) current.set(`${row.kind}\u001f${row.key}\u001f${row.source_id}`, row.reason);
    }
    // Only what is still on is passed on (a released source is not), with the reason it has now
    for (const row of reaching) {
      const reason = current.get(`${row.kind}\u001f${row.key}\u001f${row.sourceId}`);
      if (reason === undefined) continue;
      await tx.discoverHold.upsert({
        where: { kind_key_sourceId: { kind: 'artifact', key: ref.id, sourceId: row.sourceId } },
        create: { kind: 'artifact', key: ref.id, sourceId: row.sourceId, reason },
        update: { reason, releasedAt: null, releasedGen: null },
      });
    }
    if (tooDeep && !own) await rememberHold(tx, ref, 'policy');
  }
  if (!item) return;
  // Each listing that was not off goes off before the item goes (and the item's own line is written first): the database's own log of a delete (migration 20261216140000) writes the same lines for a page an older Orbit
  // deletes, and finds nothing left to say here
  for (const listing of item.listings) {
    if (listing.state === 'off') continue;
    await tx.discoverListing.update({ where: { id: listing.id }, data: { state: 'off', reasonCode: 'unavailable', checkQueuedAt: null, askedGen: null, listedAt: null } });
    await logListing(tx, item, listing, listing.state, 'off', 'unavailable', null);
  }
  await tx.discoverEvent.create({ data: { itemId: item.id, kind: 'setting', actorId: null, data: { deleted: true, at: now.toISOString() } } });
}

// ---- The maker's setting -------------------------------------------------------------------------------------------

/** What the maker says about the shelf: let Universe choose, New only, or a shelf by id. */
export type ShelfInput = 'auto' | 'none' | { shelfId: string };

export interface DiscoverInput {
  on?: boolean;
  shelf?: ShelfInput;
  /** The optional second category. */
  second?: ShelfInput;
  /** The maker's tags, or "auto" to go back to the suggested ones. An empty list means none. */
  tags?: 'auto' | string[];
}

const shelfInput = z.union([z.literal('auto'), z.literal('none'), z.string().uuid().transform((shelfId) => ({ shelfId }))]).optional();

/** The body of the maker's request: a category is "auto", "none" or a shelf id; tags are "auto" or up to five known tags. */
export const discoverFields = {
  on: z.boolean().optional(),
  shelf: shelfInput,
  second: shelfInput,
  tags: z.union([z.literal('auto'), z.array(z.string().refine(isTag, 'Not a tag')).max(MAX_TAGS).transform(cleanTags)]).optional(),
};
export const discoverInputSchema = z.object(discoverFields).strict();

async function ensureItem(tx: Db, ref: ItemRef, now: Date): Promise<DiscoverItem> {
  const found = await tx.discoverItem.findUnique({ where: itemWhere(ref) });
  if (found) return found;
  const candidate = await candidateOf(tx, ref, now);
  if (!candidate.exists) throw new DiscoverError('not_found', 404, 'Not found.');
  try {
    return await tx.discoverItem.create({ data: ref.kind === 'artifact' ? { artifactId: ref.id } : { brickTemplateId: ref.id } });
  } catch (error) {
    // It was deleted between the read above and this write: the same answer as for something that was never there
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') throw new DiscoverError('not_found', 404, 'Not found.');
    throw error;
  }
}

async function retiredIds(tx: Db): Promise<Set<string>> {
  return new Set((await tx.discoverShelf.findMany({ where: { retiredAt: { not: null } }, select: { id: true } })).map((shelf) => shelf.id));
}

async function logShelf(tx: Db, before: DiscoverItem, after: DiscoverItem, level: 'maker' | 'lock' | 'auto', actorId: string | null): Promise<void> {
  const retired = await retiredIds(tx);
  const from = resolveShelf(before, retired);
  const to = resolveShelf(after, retired);
  const second = resolveSecond(after, to.shelfId, retired).shelfId;
  const tags = after.tagsByMaker ? after.makerTags : after.autoTags;
  await tx.discoverEvent.create({ data: { itemId: after.id, kind: level === 'lock' ? 'lock' : 'shelf', actorId, data: { level, from: from.shelfId, to: to.shelfId, source: to.source, second, tags } } });
}

/**
 * The maker sets "On Discover" and/or the shelf, for an item that is theirs (the caller has already checked that). Turning it on sends
 * nothing anywhere: it makes the version that is published now a candidate, and it waits as Checking until a check answers. Moving
 * between shelves never republishes, never undoes a check and never restarts D13: only the shelf columns change.
 */
export async function setOnDiscover(ref: ItemRef, input: DiscoverInput, actorId: string, now: Date = new Date()): Promise<DiscoverStatus> {
  if (input.on === undefined && input.shelf === undefined && input.second === undefined && input.tags === undefined) throw new DiscoverError('nothing_to_change', 422, 'Say what to change.');
  await prisma.$transaction(async (tx) => {
    await lockSubject(tx, ref);
    const item = await ensureItem(tx, ref, now);
    const picked = async (answer: ShelfInput): Promise<{ state: ChoiceState; shelfId: string | null }> => {
      if (answer === 'auto') return { state: 'unanswered', shelfId: null };
      if (answer === 'none') return { state: 'none', shelfId: null };
      const shelf = await activeShelf(tx, answer.shelfId);
      assertShelfFits(shelf, ref.kind);
      return { state: 'shelf', shelfId: shelf.id };
    };
    // One request may change all three, so swapping the two categories never passes through a state where both are the same
    const data: Prisma.DiscoverItemUncheckedUpdateInput = {};
    let next: DiscoverItem = item;
    if (input.shelf !== undefined) {
      const main = await picked(input.shelf);
      const change = { makerShelfState: main.state, makerShelfId: main.shelfId };
      Object.assign(data, change);
      next = { ...next, ...change };
    }
    if (input.second !== undefined) {
      const second = await picked(input.second);
      if (second.shelfId && second.shelfId === resolveShelf(next, await retiredIds(tx)).shelfId) throw new DiscoverError('same_category', 422, 'The second category must differ from the main one.');
      Object.assign(data, { makerSecondState: second.state, makerSecondId: second.shelfId });
    }
    if (input.tags !== undefined) {
      Object.assign(data, input.tags === 'auto' ? { tagsByMaker: false, makerTags: [] } : { tagsByMaker: true, makerTags: cleanTags(input.tags) });
    }
    if (Object.keys(data).length) {
      const saved = await tx.discoverItem.update({ where: { id: item.id }, data });
      await logShelf(tx, item, saved, 'maker', actorId);
    }
    if (input.on !== undefined && input.on !== item.onDiscover) {
      // Every switch is a change that can cost a check, so there are only so many an hour (Off and On again is not a way to ask again and again)
      // Turning it Off asks nothing of anyone, so only turning it On is limited (the history is kept either way)
      const recent = input.on ? await tx.discoverEvent.count({ where: { itemId: item.id, kind: 'setting', createdAt: { gt: new Date(now.getTime() - HOUR_MS) } } }) : 0;
      if (recent >= MAX_SWITCHES_PER_HOUR) throw new DiscoverError('too_many_changes', 429, 'That changed too many times in the last hour. Try again later.');
      await tx.discoverItem.update({ where: { id: item.id }, data: { onDiscover: input.on } });
      await tx.discoverEvent.create({ data: { itemId: item.id, kind: 'setting', actorId, data: { on: input.on } } });
    }
    await reconcileDiscover(tx, ref, { now, actorId });
  });
  return discoverStatus(ref, now);
}

const HOUR_MS = 60 * 60 * 1000;
/** How many times an hour one item's "On Discover" may be switched. */
export const MAX_SWITCHES_PER_HOUR = 12;

// ---- Universe's lock ----------------------------------------------------------------------------------------------

/** An admin lock on the shelf: it beats the maker's choice, and it says who set it. `shelfId: null` locks "None (New only)". */
export async function lockShelf(itemId: string, shelfId: string | null, adminId: string, now: Date = new Date()): Promise<void> {
  const found = await prisma.discoverItem.findUnique({ where: { id: itemId } });
  if (!found) throw new DiscoverError('not_found', 404, 'Not found.');
  await prisma.$transaction(async (tx) => {
    await lockSubject(tx, refOf(found));
    const item = await tx.discoverItem.findUnique({ where: { id: itemId } });
    if (!item) throw new DiscoverError('not_found', 404, 'Not found.');
    let data: { lockState: string; lockShelfId: string | null } = { lockState: 'none', lockShelfId: null };
    if (shelfId !== null) {
      const locked = await activeShelf(tx, shelfId);
      assertShelfFits(locked, refOf(item).kind);
      data = { lockState: 'shelf', lockShelfId: locked.id };
    }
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
  /** A hold by Universe, distinct from an automatic verdict. No case details leave the admin queue. */
  held?: true;
  /** The Discover item (null until the setting or the shelf was first set): what an admin lock names. */
  itemId: string | null;
  /** When the listed version went on Discover. */
  listedAt?: string;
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
    /** Set by Universe: who is a role, never a person's id or name. */
    lock: { state: 'shelf' | 'none'; shelfId: string | null; by: 'universe'; at: string | null } | null;
  };
  second: {
    chosen: string | null;
    source: 'maker' | 'auto' | null;
    maker: { state: ChoiceState; shelfId: string | null };
    auto: string | null;
  };
  tags: { chosen: string[]; source: 'maker' | 'auto' | null };
  /** Only for a version a check refused (see isRefused): whether the maker can ask a person, has asked, or was answered "no". */
  review?: ReviewState;
}

/**
 * The status read. Note for the routes: it may WRITE. When the setting is on and the published version has no live listing (a write path of an
 * older Orbit running beside this one skipped the step) it runs the same reconcile every write runs. It never skips a wait or a hold.
 */
export async function discoverStatus(ref: ItemRef, now: Date = new Date()): Promise<DiscoverStatus> {
  // The item with its listings, the version that may be listed and the hold that reaches it are read in ONE snapshot: a publish between two
  // separate reads could pair a version with the listing of an older state (an old "off" listing for a version that was just published)
  const read = () =>
    prisma.$transaction(
      async (tx) => {
        const found = await tx.discoverItem.findUnique({ where: itemWhere(ref), include: { listings: true } });
        if (!found) return { item: null, candidate: null, hold: null, released: [], gate: 0 };
        const gate = await readGate(tx, ref);
        const candidate = await candidateOf(tx, ref, now);
        const own = found.universeHold && isNeedsChangesReason(found.universeHold) ? found.universeHold : null;
        const reaching = own ? null : await reachingHolds(tx, ref);
        return { item: found, candidate, hold: own ?? (reaching ? heldBy(reaching) : null), released: reaching?.released ?? [], gate };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  let { item, candidate, hold, released, gate } = await read();
  if (item?.onDiscover && candidate) {
    // The version that is published now has no listing, or only an off one, although it may be listed: a write path of an older Orbit running
    // beside this one skipped the step that makes it. Bring the item in line (the same step every write takes) rather than say "Checking"
    // for something nobody will ever look at.
    const listing = item.listings.find((one) => one.versionNumber === candidate!.version);
    // It disagrees with what the item allows now: no listing or an off one; a title that changed (an older Orbit republished after a rename);
    // a hold that reaches it (a page it was copied from, a template with the same content) it does not show yet (or shows with another reason
    // than the one that holds it now), or one that went and left it held
    // A maker who is banned from everywhere gets none of it: a ban hides the item and starts nothing, whatever the listing says (the same rule as
    // the sweep, which skips the version without a listing, a renamed one and one that was off while the ban lasts; what a hold or a listing that
    // no longer matches its item needs is done by the sweep, which does not look at the ban)
    const disagrees =
      !candidate.banned &&
      candidate.version !== null &&
      (!listing ||
        listing.state === 'off' ||
        // its publication was ended and restored by something that did not tell Discover (an older Orbit)
        listing.gateGen !== gate ||
        listing.shownTitle !== candidate.title ||
        (hold ? listing.state !== 'needs_changes' || listing.reasonCode !== hold : listing.state === 'needs_changes' && !listing.heldReason) ||
        (!hold && listing.state === 'needs_changes' && !!listing.heldReason && listing.reasonCode !== listing.heldReason) ||
        // a hold that reached it was released after its approval (or its question), and nothing brought it in line
        (!hold && releasedAfter(listing, released) !== null));
    if (disagrees) {
      await prisma.$transaction((tx) => reconcileDiscover(tx, ref, { now }));
      // Both are read again after the repair, together
      ({ item, candidate, hold, released, gate } = await read());
    }
  }
  const retired = new Set((await prisma.discoverShelf.findMany({ where: { retiredAt: { not: null } }, select: { id: true } })).map((shelf) => shelf.id));
  const facts = item ?? { shelfAutoId: null, makerShelfState: 'unanswered', makerShelfId: null, lockState: 'unlocked', lockShelfId: null, secondAutoId: null, makerSecondState: 'unanswered', makerSecondId: null, tagsByMaker: false, makerTags: [] as string[], autoTags: [] as string[] };
  const resolved = resolveShelf(facts, retired);
  const also = resolveSecond(facts, resolved.shelfId, retired);
  const second: DiscoverStatus['second'] = { chosen: also.shelfId, source: also.source, maker: { state: facts.makerSecondState as ChoiceState, shelfId: facts.makerSecondId }, auto: facts.secondAutoId };
  const chosenTags = facts.tagsByMaker ? facts.makerTags : facts.autoTags;
  const tags: DiscoverStatus['tags'] = { chosen: cleanTags(chosenTags), source: facts.tagsByMaker ? 'maker' : chosenTags.length ? 'auto' : null };
  const shelf: DiscoverStatus['shelf'] = {
    chosen: resolved.shelfId,
    source: resolved.source,
    maker: { state: facts.makerShelfState as ChoiceState, shelfId: facts.makerShelfId },
    auto: facts.shelfAutoId,
    lock: item && item.lockState !== 'unlocked' ? { state: item.lockState as 'shelf' | 'none', shelfId: item.lockShelfId, by: 'universe', at: item.lockedAt?.toISOString() ?? null } : null,
  };
  if (!item || !item.onDiscover || !candidate) return { itemId: item?.id ?? null, on: false, state: 'off', version: null, reason: null, shelf, second, tags };
  if (candidate.version === null) return { itemId: item.id, on: true, state: 'not_listed', version: null, reason: reasonOf(candidate.whyNone), shelf, second, tags };
  // A maker who is banned from everywhere is in no list: said as "not listed", whatever the listing says (it is left as it is for when the ban ends)
  if (candidate.banned) return { itemId: item.id, on: true, state: 'not_listed', version: candidate.version, reason: reasonOf('unavailable'), shelf, second, tags };
  const listing = item.listings.find((one) => one.versionNumber === candidate!.version);
  // A hold that reaches the item in the SAME snapshot decides what is said, whatever the stored listing says yet (the repair above, or the step that fans a hold out to a copy, may not have written it), whatever counter the
  // listing carries (a legacy writer may have ended and restored the publication again since) and even when the version has no listing at all (a legacy writer published a new version after the repair): the lists and the
  // queue already leave a held item out, so it is "needs changes" with the hold's reason, never "Checking" for a check nobody will be asked, and never "not listed" without the reason. A listing that is off from an earlier time (a version
  // that was published before, then ended, and published again by a legacy writer) is no exception: what it says is the old state, and the maker is told why the item is held.
  if (hold) return { held: true, itemId: item.id, on: true, state: 'needs_changes', version: candidate.version, reason: reasonOf(hold), shelf, second, tags };
  // Only a listing that is there says where it stands; a version with none (and no hold) is simply not listed (never "Checking" with nothing queued)
  if (!listing) return { itemId: item.id, on: true, state: 'not_listed', version: candidate.version, reason: null, shelf, second, tags };
  // The listing and the counter come from one snapshot: a listing made under another counter than the publication has now (its publication was ended and restored by something that did not tell
  // Discover, after the repair above or when the repair could not run) says nothing about what is published now. It is not listed until the sweep (or the next read) has asked again
  if (listing.gateGen !== gate) return { itemId: item.id, on: true, state: 'not_listed', version: candidate.version, reason: null, shelf, second, tags };
  // An approval or a question asked before a hold that reached this item was released (the release is in this snapshot, its fan-out to this item has not run yet) is not the one the queue will answer: it is asked again
  // by the next step, and until then it is not listed (a question asked after the release says "Checking" as before)
  if (releasedAfter(listing, released) !== null) return { itemId: item.id, on: true, state: 'not_listed', version: candidate.version, reason: null, shelf, second, tags };
  // "On Discover since": told only while it is listed
  const since = listing.state === 'on_discover' && listing.listedAt ? { listedAt: listing.listedAt.toISOString() } : {};
  const review = isRefused(listing) ? { review: await reviewOf(listing) } : {};
  return { itemId: item.id, on: true, state: listing.state as ListingState, ...since, ...review, version: candidate.version, reason: reasonOf(listing.reasonCode), shelf, second, tags };
}

// ---- The check engine's side --------------------------------------------------------------------------------------

export type CheckOutcome =
  | { kind: 'pass'; /** The automatic shelf, when the check is sure of one. Never a Pick. */ shelfId?: string | null; secondId?: string | null; tags?: string[] }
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
  /** The title Discover shows for this version: the subject of the check is exactly what will be shown. */
  shownTitle: string;
  queuedAt: Date | null;
}

/**
 * Items that are On Discover with a version that may be listed but no live listing for it: a write path of an older Orbit running beside this
 * one (a rolling deploy), or a future path that forgot the step, skipped it. Each is brought in line by the same step every write takes.
 * Returns how many it brought in line (one that fails is logged and skipped, never a reason to stop).
 */
export async function reconcileMissing(limit = 100, now: Date = new Date()): Promise<number> {
  return (await reconcileMissingBatch(limit, now)).handled;
}

/** Where the last batch of the sweep ended: the next one starts after it, so an item that fails every time never takes the place of the others. */
export interface SweepCursor {
  updatedAt: Date;
  id: string;
}

/**
 * One batch of the sweep: `selected` is how many items it looked at (a full batch means there may be more), `handled` how many it brought in
 * line (one that fails is logged, counted in `selected` only), `last` where it ended (the cursor to continue from), null when it found nothing.
 */
export async function reconcileMissingBatch(limit = 100, now: Date = new Date(), after: SweepCursor | null = null): Promise<{ selected: number; handled: number; last: SweepCursor | null }> {
  const size = Math.max(1, Math.min(limit, 500));
  const afterSql = after ? Prisma.sql`AND (i."updated_at", i."id") > (${after.updatedAt}, ${after.id})` : Prisma.empty;
  // Exactly what candidateOf would accept, so every row this finds is one reconcile will really change (never one it can do nothing for, which
  // would take the place of items that need it), oldest setting first. A maker who is banned from everywhere has no listing made while the ban
  // lasts (it is made when the ban ends); one that exists is left as it is.
  const rows = await prisma.$queryRaw<Array<{ id: string; updated_at: Date; artifact_id: string | null; brick_template_id: string | null }>>(Prisma.sql`
    SELECT i."id", i."updated_at", i."artifact_id", i."brick_template_id"
    FROM "discover_items" i
    LEFT JOIN "artifacts" a ON a."id" = i."artifact_id"
    LEFT JOIN "brick_templates" t ON t."id" = i."brick_template_id"
    LEFT JOIN "bots" b ON b."id" = t."bot_id"
    WHERE i."on_discover" ${afterSql} AND (
      (a."id" IS NOT NULL AND a."owner_id" IS NOT NULL AND a."open_scope" IN ('link', 'public') AND a."published_version" IS NOT NULL
        AND (a."expires_at" IS NULL OR a."expires_at" > ${now})
        AND EXISTS (SELECT 1 FROM "artifact_versions" v WHERE v."artifact_id" = a."id" AND v."number" = a."published_version")
        AND NOT ${bannedSql(Prisma.sql`a."owner_id"`, now)}
        AND NOT EXISTS (SELECT 1 FROM "discover_listings" l WHERE l."item_id" = i."id" AND l."version_number" = a."published_version" AND l."state" <> 'off'
          AND l."shown_title" = COALESCE(a."published_title", a."title")))
      OR (t."id" IS NOT NULL AND t."stopped_at" IS NULL AND t."audience" = 'everyone' AND b."deleted_at" IS NULL
        AND EXISTS (SELECT 1 FROM "brick_template_versions" tv WHERE tv."template_id" = t."id" AND tv."number" = t."current_version")
        AND NOT ${bannedSql(Prisma.sql`t."maker_id"`, now)}
        AND NOT EXISTS (SELECT 1 FROM "discover_listings" l WHERE l."item_id" = i."id" AND l."version_number" = t."current_version" AND l."state" <> 'off'
          AND l."shown_title" = (SELECT tv."name" FROM "brick_template_versions" tv WHERE tv."template_id" = t."id" AND tv."number" = t."current_version")))
      -- A maker banned from everywhere, and a listing that is off but keeps the verdict of another title than the one published now (a legacy writer renamed the page during the ban): the
      -- deferral forgets the verdict, so the old title coming back is asked again. It queues nothing (a ban starts no check), and the row stops matching once the verdict is gone. (Pages only: the name of a shared
      -- template version never changes, so its title cannot differ from its listing's)
      OR EXISTS (SELECT 1 FROM "discover_listings" l WHERE l."item_id" = i."id" AND l."state" = 'off' AND l."held_reason" IS NOT NULL AND ${notHeldSql()} AND (
        (a."id" IS NOT NULL AND a."owner_id" IS NOT NULL AND a."open_scope" IN ('link', 'public') AND a."published_version" = l."version_number"
          AND (a."expires_at" IS NULL OR a."expires_at" > ${now})
          AND EXISTS (SELECT 1 FROM "artifact_versions" v WHERE v."artifact_id" = a."id" AND v."number" = l."version_number")
          AND l."shown_title" <> COALESCE(a."published_title", a."title") AND ${bannedSql(Prisma.sql`a."owner_id"`, now)})))
      -- A listing that is not off and no longer matches the item. The test can be NULL (an older Orbit cleared published_version: a comparison with
      -- NULL is not false), and NOT NULL is not true: "is not true" catches both. A ban is not part of it (structurallyEligibleSql): it hides
      -- the item in the lists and the queue, and a listing that was approved stays approved for when the ban ends
      OR EXISTS (SELECT 1 FROM "discover_listings" l WHERE l."item_id" = i."id" AND l."state" <> 'off' AND (${structurallyEligibleSql(now)}) IS NOT TRUE)
      -- Held by a hold that reaches it, but not brought in line (more copies than one hold walks through, a failure half way): it is held now
      OR EXISTS (SELECT 1 FROM "discover_listings" l WHERE l."item_id" = i."id" AND l."state" IN ('checking', 'on_discover', 'cant_verify')
        AND (${structurallyEligibleSql(now)}) IS TRUE AND NOT (${notHeldSql()}))
      -- Held by Universe, and no hold reaches it any more (the release did not get to it, or a verdict covered by the hold is back): it is a new question
      OR EXISTS (SELECT 1 FROM "discover_listings" l WHERE l."item_id" = i."id" AND l."state" = 'needs_changes'
        AND (l."held_reason" IS NULL OR l."reason_code" IS DISTINCT FROM l."held_reason")
        AND (${structurallyEligibleSql(now)}) IS TRUE AND (${notHeldSql()}))
      -- Approved (or asked) before a hold that reaches it was released, and not brought in line since (the release's own step failed, or a hold
      -- was released before the one that should have held it got there): it is a new question
      OR EXISTS (SELECT 1 FROM "discover_listings" l WHERE l."item_id" = i."id"
        AND (${structurallyEligibleSql(now)}) IS TRUE AND ${notHeldSql()} AND ${staleSql()})
    )
    ORDER BY i."updated_at" ASC, i."id" ASC
    LIMIT ${size}`);
  // One item that cannot be brought in line (it throws every time) must not stop the others, nor make every run fail: it is told to the logs and
  // the rest go on. It stays among the first the next time, which costs one slot of the batch.
  let handled = 0;
  for (const row of rows) {
    const ref: ItemRef = row.artifact_id ? { kind: 'artifact', id: row.artifact_id } : { kind: 'brick_template', id: row.brick_template_id as string };
    try {
      await prisma.$transaction((tx) => reconcileDiscover(tx, ref, { now }));
      handled += 1;
    } catch (error) {
      console.error(`[Discover] Could not bring ${ref.kind} ${ref.id} in line:`, error instanceof Error ? error.message : 'unknown');
    }
  }
  const last = rows[rows.length - 1];
  return { selected: rows.length, handled, last: last ? { updatedAt: last.updated_at, id: last.id } : null };
}

/**
 * The listings waiting for a check, oldest first, and only those whose time has come (a version that keeps coming back waits longer each time:
 * recheckDelayMs). This is the queue the check engine reads (a row in Checking IS the job: it carries the version, the title and the epoch to
 * answer with). First it brings in line any item that has a listable version and no listing (reconcileMissing); reading changes nothing else.
 * The sweep does not depend on this being called: Orbit runs it by itself (lib/discover-sweep.ts, started in instrumentation.ts), so what a failed
 * hold or release left half done is finished whether or not anything is reading the queue.
 */
export async function listChecking(limit = 50, now: Date = new Date(), after?: { queuedAt: Date; listingId: string }): Promise<CheckRequest[]> {
  await reconcileMissing(100, now);
  // Only jobs that are still about what the item allows now (the same test as the lists), before the batch is cut: a job for something an older
  // Orbit unpublished or renamed meanwhile never takes the place of a real one
  const rows = await prisma.$queryRaw<Array<{ id: string; epoch: number; version_number: number; shown_title: string; check_queued_at: Date | null; artifact_id: string | null; brick_template_id: string | null }>>(Prisma.sql`
    SELECT l."id", l."epoch", l."version_number", l."shown_title", l."check_queued_at", i."artifact_id", i."brick_template_id"
    FROM "discover_listings" l
    JOIN "discover_items" i ON i."id" = l."item_id" AND i."on_discover"
    LEFT JOIN "artifacts" a ON a."id" = i."artifact_id"
    LEFT JOIN "brick_templates" t ON t."id" = i."brick_template_id"
    LEFT JOIN "bots" b ON b."id" = t."bot_id"
    WHERE l."state" = 'checking' AND l."check_queued_at" <= ${now}
      AND ${stillEligibleSql(now)}
      AND ${notHeldSql()}
      AND NOT ${staleSql()}
    ${after ? Prisma.sql`AND (l."check_queued_at", l."id") > (${after.queuedAt}, ${after.listingId})` : Prisma.empty}
    ORDER BY l."check_queued_at" ASC, l."id" ASC
    LIMIT ${Math.max(1, Math.min(limit, 500))}`);
  return rows.map((row) => {
    const ref: ItemRef = row.artifact_id ? { kind: 'artifact', id: row.artifact_id } : { kind: 'brick_template', id: row.brick_template_id as string };
    return { listingId: row.id, epoch: row.epoch, kind: ref.kind, subjectId: ref.id, version: row.version_number, shownTitle: row.shown_title, queuedAt: row.check_queued_at };
  });
}

export type Accepted = { accepted: true; state: ListingState } | { accepted: false; why: 'stale' };

/** A check's answer must be one of the three shapes, with a fixed reason where it has one: nothing a check sends is trusted as it comes. */
function checkedOutcome(outcome: unknown): CheckOutcome {
  const given = outcome as { kind?: unknown; reason?: unknown; shelfId?: unknown; secondId?: unknown; tags?: unknown } | null;
  switch (given?.kind) {
    case 'pass':
      if (given.shelfId !== undefined && given.shelfId !== null && (typeof given.shelfId !== 'string' || given.shelfId.length === 0)) throw new DiscoverError('invalid_outcome', 422, 'That is not an answer Discover knows.');
      // The extras never make a pass invalid: anything that is not what it should be is left out
      return {
        kind: 'pass',
        ...(given.shelfId !== undefined ? { shelfId: given.shelfId as string | null } : {}),
        ...(typeof given.secondId === 'string' && given.secondId ? { secondId: given.secondId } : {}),
        ...(Array.isArray(given.tags) ? { tags: cleanTags(given.tags.filter((tag): tag is string => typeof tag === 'string')) } : {}),
      };
    case 'needs_changes':
      if (!isNeedsChangesReason(given.reason)) throw new DiscoverError('invalid_reason', 422, 'That is not a reason Discover knows.');
      return { kind: 'needs_changes', reason: given.reason };
    case 'cant_verify':
      if (!isCantVerifyReason(given.reason)) throw new DiscoverError('invalid_reason', 422, 'That is not a reason Discover knows.');
      return { kind: 'cant_verify', reason: given.reason };
    default:
      throw new DiscoverError('invalid_outcome', 422, 'That is not an answer Discover knows.');
  }
}

/**
 * A check's answer. It lands only if it is still the answer to the question that is open: the listing is there, still Checking, for the same
 * epoch, and, after the item is read again in this very step, the version is still published, still On Discover and still permitted. Anything
 * else is dropped as stale (and the item is brought in line with what it allows, as every write does). A pass lists the version in New and may
 * set the automatic shelf; it never touches a Pick, the maker's choice or Universe's lock. "Needs changes" sticks to this version and title.
 */
export async function acceptCheckResult(input: { listingId: string; epoch: number; outcome: CheckOutcome }, askedNow?: Date, handover?: {
  tx: Db;
  // A replacement can only supersede this same job's applied receipt, on the same question.
  replace?: { jobId: string; claim: number; fingerprint: string; waitForPicture: boolean };
}): Promise<Accepted> {
  const outcome = checkedOutcome(input.outcome);
  const found = await (handover?.tx ?? prisma).discoverListing.findUnique({ where: { id: input.listingId }, select: { itemId: true, item: { select: { artifactId: true, brickTemplateId: true } } } });
  if (!found) return { accepted: false, why: 'stale' };
  const ref = refOf(found.item);
  const apply = async (tx: Db): Promise<Accepted> => {
    // The publication is held still first (see lockPublication): an older Orbit that ends and restores it waits until this answer is written, so an answer is never written
    // for a question that belongs to a publication that is gone, and a verdict written before such a change stands
    await lockPublication(tx, ref);
    // The item's lock first, then the release clock, then everything else: an approval carries the tick read here, so a hold of a page this one
    // was copied from that is released while this step runs (its own step commits, the step that brings this item in line waits for the lock
    // held here) is a release AFTER this approval whatever the time says, and the approval is asked again
    await lockSubject(tx, ref);
    const clock = await readClock(tx);
    await reconcileDiscover(tx, ref, askedNow ? { now: askedNow } : {});
    // The moment of the answer is taken when this step has the item's lock (reconcile took it), not before waiting for it
    const now = askedNow ?? new Date();
    const listing = await tx.discoverListing.findUnique({ where: { id: input.listingId } });
    // Only the question that is open AND due: a check that was held back (recheckDelayMs) cannot be answered early either
    const stale = { accepted: false, why: 'stale' } as const;
    if (!listing || listing.epoch !== input.epoch) return stale;
    const replacement = handover?.replace;
    if (replacement) {
      const answered = listing.state === 'on_discover' || (listing.state === 'needs_changes' && !!listing.heldReason)
        || (listing.state === 'cant_verify' && isUndecidedReason(listing.reasonCode));
      if (!answered) return stale;
      const prior = await tx.decisionReceipt.findUnique({ where: { jobId: replacement.jobId } });
      if (!prior?.applied || prior.subjectRef !== 'l:' + listing.id || prior.fingerprint !== replacement.fingerprint || prior.claim >= replacement.claim) return stale;
    } else if (listing.state !== 'checking' || !listing.checkQueuedAt || listing.checkQueuedAt > now) return stale;
    // One more look at what reaches the item, now that the answer is about to be written: a hold of a page it was copied from that was put on and
    // released while this step ran has committed its own rows by now, and the question it answers is not the open one any more
    await reconcileDiscover(tx, ref, askedNow ? { now: askedNow } : {});
    const open = await tx.discoverListing.findUnique({ where: { id: input.listingId }, select: { state: true, epoch: true } });
    if (!open || open.state !== listing.state || open.epoch !== input.epoch) return stale;
    if (handover) {
      // In particular, a ban hides an otherwise current version without changing its state.
      const eligible = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT l.id FROM discover_listings l JOIN discover_items i ON i.id = l.item_id AND i.on_discover
        LEFT JOIN artifacts a ON a.id = i.artifact_id
        LEFT JOIN brick_templates t ON t.id = i.brick_template_id LEFT JOIN bots b ON b.id = t.bot_id
        WHERE l.id = ${listing.id} AND ${stillEligibleSql(now)} AND ${notHeldSql()} AND NOT ${staleSql()}`);
      if (!eligible.length) return stale;
    }
    const item = await tx.discoverItem.findUniqueOrThrow({ where: { id: listing.itemId } });
    if (replacement?.waitForPicture) {
      // A refusal was superseded before the other slot had a chance to run. Keep the same
      // epoch and the answered slot, without treating the missing evidence as a pass.
      await tx.discoverListing.update({ where: { id: listing.id }, data: {
        state: 'checking', reasonCode: null, heldReason: null, checkQueuedAt: now, askedGen: clock, listedAt: null,
      } });
      await logListing(tx, item, listing, listing.state, 'checking', null, null);
      return { accepted: true, state: 'checking' };
    }
    if (outcome.kind === 'pass') {
      // A shelf is optional: one that was retired since the check began is simply not used (the version is listed in New). One that is not there,
      // or does not fit the item, is still refused
      let autoShelf = outcome.shelfId ?? null;
      if (autoShelf) {
        // One read decides all of it (two reads could see a retirement that lands between them: one pass would be refused, the same pass a
        // moment earlier or later would be listed)
        const asked = await tx.discoverShelf.findUnique({ where: { id: autoShelf }, select: { artifactsOnly: true, retiredAt: true } });
        if (!asked) throw new DiscoverError('shelf_not_found', 404, 'No such shelf.');
        assertShelfFits(asked, ref.kind);
        if (asked.retiredAt) autoShelf = null;
      }
      // A later answer that keeps it listed (another shelf, say) keeps the time it went on Discover
      const listedAt = listing.state === 'on_discover' ? listing.listedAt ?? now : now;
      await tx.discoverListing.update({ where: { id: listing.id }, data: { state: 'on_discover', reasonCode: null, heldReason: null, checkQueuedAt: null, askedGen: clock, listedAt } });
      // The second category is an extra: one that is gone, retired or does not fit is left out, never a reason to refuse the pass
      let autoSecond = outcome.secondId ?? null;
      if (autoSecond) {
        const also = await tx.discoverShelf.findUnique({ where: { id: autoSecond }, select: { artifactsOnly: true, retiredAt: true } });
        if (!also || also.retiredAt || (also.artifactsOnly && ref.kind !== 'artifact') || autoSecond === autoShelf) autoSecond = null;
      }
      if (outcome.shelfId !== undefined) {
        const saved = await tx.discoverItem.update({ where: { id: item.id }, data: { shelfAutoId: autoShelf, secondAutoId: autoSecond, autoTags: cleanTags(outcome.tags ?? []) } });
        await logShelf(tx, item, saved, 'auto', null);
      }
      await logListing(tx, item, listing, listing.state, 'on_discover', null, null);
      return { accepted: true as const, state: 'on_discover' as const };
    }
    const state: ListingState = outcome.kind;
    await tx.discoverListing.update({
      where: { id: listing.id },
      data: { state, reasonCode: outcome.reason, checkQueuedAt: null, askedGen: null, listedAt: null, ...(outcome.kind === 'needs_changes' ? { heldReason: outcome.reason } : {}) },
    });
    await logListing(tx, item, listing, listing.state, state, outcome.reason, null);
    // The maker's Brick says so once (lib/discover-notices): for a page, and only for a "no" a person can act on
    if (ref.kind === 'artifact' && isRefused({ state, reasonCode: outcome.reason, heldReason: outcome.kind === 'needs_changes' ? outcome.reason : null })) {
      await tx.discoverEvent.create({ data: { itemId: item.id, listingId: listing.id, kind: 'notice', data: { version: listing.versionNumber, reason: outcome.reason } } });
    }
    return { accepted: true as const, state };
  };
  const answer = async (tx: Db): Promise<Accepted> => {
    const said = await apply(tx);
    // A second look can replace a "no" that somebody asked about
    if (said.accepted) await closeSupersededReviews(tx, found.itemId, askedNow ?? new Date());
    return said;
  };
  return handover ? answer(handover.tx) : prisma.$transaction(answer);
}

/**
 * A person overrules a check's "no" for the version it refused: it is listed as a pass would list it. Only that answer: a new version, a new
 * title, a hold or a new question since the person looked makes it another one, and nothing changes. The epoch moves on, so a late answer to
 * the old question (the picture check, say) can never land on what a person decided.
 */
export async function approveRefused(listingId: string, revision: string, adminId: string, record?: RecordCaseAction, askedNow?: Date): Promise<boolean> {
  const found = await prisma.discoverListing.findUnique({ where: { id: listingId }, select: { item: { select: { artifactId: true, brickTemplateId: true } } } });
  if (!found) return false;
  const ref = refOf(found.item);
  return prisma.$transaction(async (tx) => {
    await lockPublication(tx, ref);
    await lockSubject(tx, ref);
    const clock = await readClock(tx);
    await reconcileDiscover(tx, ref, askedNow ? { now: askedNow } : {});
    const now = askedNow ?? new Date();
    const listing = await tx.discoverListing.findUnique({ where: { id: listingId } });
    if (!listing || !isRefused(listing) || !refusalForms(refusalRevision(listing)).includes(revision)) return false;
    const eligible = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT l.id FROM discover_listings l JOIN discover_items i ON i.id = l.item_id AND i.on_discover
      LEFT JOIN artifacts a ON a.id = i.artifact_id
      LEFT JOIN brick_templates t ON t.id = i.brick_template_id LEFT JOIN bots b ON b.id = t.bot_id
      WHERE l.id = ${listing.id} AND ${stillEligibleSql(now)} AND ${notHeldSql()} AND NOT ${staleSql()}`);
    if (!eligible.length) return false;
    const item = await tx.discoverItem.findUniqueOrThrow({ where: { id: listing.itemId } });
    const listed = await tx.discoverListing.update({
      where: { id: listing.id },
      data: { state: 'on_discover', reasonCode: null, heldReason: null, epoch: listing.epoch + 1, checkQueuedAt: null, askedGen: clock, listedAt: now },
    });
    await logListing(tx, item, listed, listing.state, 'on_discover', null, adminId);
    await record?.(tx);
    return true;
  });
}

/**
 * "We could not verify it yet" back to Checking: for the engine to ask again once it can (a route came back, coverage was added). Same
 * version, new epoch, so an answer to the earlier question can never land. Only a listing that cannot be verified moves, and not one that
 * is too large (asking again would end the same way; a smaller version is a new version); a listing that needs changes waits for a new
 * version, as the maker is told. The wait grows each time (recheckDelayMs).
 */
export async function recheckListing(listingId: string, askedNow?: Date, expected?: { epoch: number; reason: CantVerifyReason }): Promise<boolean> {
  const found = await prisma.discoverListing.findUnique({ where: { id: listingId }, select: { item: { select: { artifactId: true, brickTemplateId: true } } } });
  if (!found) return false;
  const ref = refOf(found.item);
  return prisma.$transaction(async (tx) => {
    // The publication is held still from here to the commit (see lockPublication): the counter read below is the one this question is stamped with, and it cannot move before the question is written
    await lockPublication(tx, ref);
    await lockSubject(tx, ref);
    const clock = await readClock(tx);
    const gate = await readGate(tx, ref);
    await reconcileDiscover(tx, ref, askedNow ? { now: askedNow } : {});
    const now = askedNow ?? new Date();
    const listing = await tx.discoverListing.findUnique({ where: { id: listingId } });
    if (!listing || listing.state !== 'cant_verify' || listing.reasonCode === 'too_large') return false;
    if (expected && (listing.epoch !== expected.epoch || listing.reasonCode !== expected.reason)) return false;
    const item = await tx.discoverItem.findUniqueOrThrow({ where: { id: listing.itemId } });
    const epoch = listing.epoch + 1;
    // A new question, asked now: it belongs to the clock as read, or to a release that committed since and that this step can see (the same
    // rule as the check reconcile asks), so that release does not find the question it came before older than itself
    const reaching = await reachingHolds(tx, ref);
    // A hold that was put on a page it was copied from after the first look above (that step waits for this one's lock to bring the item in
    // line) is live now: the question cannot run, so the item is brought in line with it here and nothing is asked
    if (heldBy(reaching)) {
      await reconcileDiscover(tx, ref, askedNow ? { now: askedNow } : {});
      return false;
    }
    const { released } = reaching;
    const next = await tx.discoverListing.update({ where: { id: listing.id }, data: { state: 'checking', reasonCode: null, epoch, ...asked(now, epoch, askedAtTick(clock, released), gate), listedAt: null } });
    await tx.discoverItem.update({ where: { id: item.id }, data: { shelfAutoId: null, secondAutoId: null, autoTags: [] } });
    await logListing(tx, item, next, 'cant_verify', 'checking', null, null);
    await closeSupersededReviews(tx, item.id, now);
    return true;
  });
}

// ---- Universe takes a version off -------------------------------------------------------------------------------------

/** A moderator action and its private case transition must either both commit or both roll back. */
type RecordCaseAction = (tx: Db) => Promise<void>;
/** Looks at the item under its lock, before anything is written, and throws to refuse. */
export type ExpectHold = (tx: Db, itemId: string) => Promise<void>;

/**
 * "The hold I looked at is the hold that is there": the number of hold and release events the item has had. Every hold and every release writes
 * one in the step that makes it, so a count that moved means somebody held, released or replaced a hold since. 409 when it did.
 */
export const expectHoldCount = (holdGen: number): ExpectHold => async (tx, itemId) => {
  if ((await tx.discoverEvent.count({ where: { itemId, kind: 'hold' } })) !== holdGen) {
    throw new DiscoverError('changed', 409, 'The hold changed since you looked. Look again.');
  }
};

/** The holds that reach this item from an item that no longer exists (nobody else can lift those), as the rows, in the order they are read. */
async function orphanRows(tx: Db, ref: ItemRef): Promise<ReachingHold[]> {
  const found: ReachingHold[] = [];
  for (const row of (await reachingHolds(tx, ref)).rows) {
    const there = row.kind === 'artifact' ? await tx.artifact.findUnique({ where: { id: row.sourceId }, select: { id: true } }) : await tx.brickTemplate.findUnique({ where: { id: row.sourceId }, select: { id: true } });
    if (!there) found.push(row);
  }
  return found;
}

/** The sources of the holds that reach this item from an item that is gone, sorted: what an orphan release is checked against. */
export async function orphanSources(tx: Db, itemId: string): Promise<string[]> {
  const item = await tx.discoverItem.findUnique({ where: { id: itemId } });
  if (!item) return [];
  return [...new Set((await orphanRows(tx, refOf(item))).map((row) => row.sourceId))].sort();
}

/**
 * Which hold an item is held by now, as something that changes whenever the hold is set, replaced or lifted: a number that only goes up.
 *  - its own hold: how many hold and release events the item has had (every one writes one in its own step, under the item's lock, so no two
 *    holds share a number whatever the clock says; an older Orbit writes the same events)
 *  - a hold that reaches it from another item: the same for each such item that is still there ("via:source:item:count,..."; one that is gone
 *    cannot change)
 *  - null: nothing holds it
 */
export async function holdRevision(tx: Db, itemId: string, known?: Reaching): Promise<string | null> {
  const item = await tx.discoverItem.findUnique({ where: { id: itemId } });
  if (!item) return null;
  if (item.universeHold) return String(await tx.discoverEvent.count({ where: { itemId, kind: 'hold' } }));
  const ref = refOf(item);
  const sources = [...new Set((known ?? (await reachingHolds(tx, ref))).rows.map((row) => row.sourceId))].sort();
  if (!sources.length) return null;
  const parts: string[] = [];
  for (const source of sources) {
    const origin = await tx.discoverItem.findUnique({ where: itemWhere({ kind: ref.kind, id: source }), select: { id: true } });
    // The item's id is kept with its count: its events stay when it is deleted, so a case can still tell whether the hold changed since
    parts.push(source + ':' + (origin ? origin.id : '-') + ':' + (origin ? await tx.discoverEvent.count({ where: { itemId: origin.id, kind: 'hold' } }) : 0));
  }
  return 'via:' + parts.join(',');
}

// A hold or a release whose step committed and whose follow-up (bringing the items it reached in line) failed afterwards: the move stands, the
// caller must not report it as failed or ask for it again. The error is still raised, unchanged, for the callers that only ask again.
const raisedAfterCommit = new WeakSet<object>();
export function committedBeforeFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && raisedAfterCommit.has(error);
}
async function afterCommit<T>(follow: Promise<T>): Promise<T> {
  try {
    return await follow;
  } catch (error) {
    if (typeof error === 'object' && error !== null) raisedAfterCommit.add(error);
    throw error;
  }
}

/**
 * A check's "no" as something a person can be asked about: which listing and which answer it was. A new question is another one, and so is
 * another finding on the same question (a second check can replace the first one's): a person only ever decides on what they were shown.
 */
export const refusalRevision = (listing: { id: string; epoch: number; reasonCode: string | null }): string => `check:${listing.id}:${listing.epoch}:${listing.reasonCode ?? ''}`;
export const isRefusalRevision = (revision: string | null): revision is string => !!revision?.startsWith('check:');
/**
 * How a case about this "no" may be written: as now, or as one still open was written before the finding was part of it (check:listing:question).
 * Without the second, an appeal that was waiting at the release would close unanswered.
 */
export const refusalForms = (revision: string): string[] => (isRefusalRevision(revision) ? [revision, revision.split(':', 3).join(':')] : [revision]);

type Answered = Pick<DiscoverListing, 'state' | 'reasonCode' | 'heldReason'>;

/**
 * A check's "no" that the maker can ask a person about: it broke a rule (its verdict is kept in held_reason, which a hold that Universe put
 * does not set), or it may hold a password or a key. Anything else that "could not be verified" has no answer to disagree with.
 */
export const isRefused = (listing: Answered): boolean =>
  (listing.state === 'needs_changes' && !!listing.heldReason) || (listing.state === 'cant_verify' && listing.reasonCode === 'secret_found');

/**
 * A person looked at this finding on this version and kept it off: there is no second request for it. Kept as an event, so it holds however
 * the case row is used later. Another finding on the same version (its title changed and the check found something else) is another question.
 */
export async function keptOff(db: Pick<Db, 'discoverEvent'>, listing: Pick<DiscoverListing, 'id' | 'itemId' | 'reasonCode'>): Promise<Date | null> {
  const found = await db.discoverEvent.findFirst({
    where: { itemId: listing.itemId, listingId: listing.id, kind: 'review', data: { path: ['reason'], equals: listing.reasonCode ?? '' } },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  return found?.createdAt ?? null;
}

/** Where the maker's request stands for a refused version: they can still ask, they asked (and when), or a person kept it off. */
export type ReviewState = { state: 'open' } | { state: 'asked' | 'kept_off'; at: string };

async function reviewOf(listing: DiscoverListing): Promise<ReviewState> {
  const kept = await keptOff(prisma, listing);
  if (kept) return { state: 'kept_off', at: kept.toISOString() };
  const asked = await prisma.discoverCase.findFirst({
    where: { itemId: listing.itemId, closedAt: null, reviewAt: { not: null }, heldRev: { in: refusalForms(refusalRevision(listing)) } },
    select: { reviewAt: true },
  });
  return asked?.reviewAt ? { state: 'asked', at: asked.reviewAt.toISOString() } : { state: 'open' };
}

/**
 * A person keeps a check's "no" as it is. Written only while that answer is still the one there (the person was shown it); the case is closed
 * either way, by `record`, in the same step.
 */
export async function keepRefused(listingId: string, revision: string, adminId: string, record: RecordCaseAction): Promise<void> {
  const found = await prisma.discoverListing.findUnique({ where: { id: listingId }, select: { item: { select: { artifactId: true, brickTemplateId: true } } } });
  await prisma.$transaction(async (tx) => {
    if (found) {
      await lockSubject(tx, refOf(found.item));
      const listing = await tx.discoverListing.findUnique({ where: { id: listingId } });
      if (listing && isRefused(listing) && refusalForms(refusalRevision(listing)).includes(revision)) {
        await tx.discoverEvent.create({ data: { itemId: listing.itemId, listingId, kind: 'review', actorId: adminId, data: { version: listing.versionNumber, reason: listing.reasonCode } } });
      }
    }
    await record(tx);
  });
}

/** Serialize the maker's request with a hold/release. A check that could not finish is not something to review; a check that said no is. */
export async function reviewableListing(tx: Db, itemId: string, ownerId: string): Promise<{ listingId: string; revision: string | null } | null> {
  const where = { id: itemId, OR: [{ artifact: { ownerId } }, { brickTemplate: { makerId: ownerId } }] };
  const found = await tx.discoverItem.findFirst({ where });
  if (!found) return null;
  const ref = refOf(found);
  await lockSubject(tx, ref);
  const item = await tx.discoverItem.findFirst({ where });
  if (!item) return null;
  // Whether a hold reaches the item and WHICH hold it is are one read: the copy's lock does not stop the moderator of a source from lifting or
  // replacing the hold that reaches it, so the rows of the sources are taken for share (the order every release takes them for update in, so
  // none can be lifted or replaced until this step ends), and the hold is read again under them. A source that turned up between the two reads
  // is taken too, and the step reads once more.
  // A source counts as taken only when the share statement returned a row of it (a hold lifted before the statement matches nothing, and a hold
  // set again after it is a new one that is not held yet), and the sources are taken in id order: one that sorts below a source already taken
  // is not waited for (that would be the inverse of the order every release takes them in), the request is refused to be asked again.
  const taken = new Set<string>();
  let reaching = await reachingHolds(tx, ref);
  for (let round = 0; ; round++) {
    const missing = [...new Set(reaching.rows.map((row) => row.sourceId))].filter((source) => !taken.has(source)).sort();
    if (!missing.length) break;
    const busy = new DiscoverError('busy', 409, 'The holds that reach this item are changing. Try again.');
    const highest = [...taken].sort().pop();
    if (round >= 5 || (highest !== undefined && missing[0] < highest)) throw busy;
    const locked = await tx.$queryRaw<Array<{ source_id: string }>>`SELECT "source_id" FROM "discover_holds" WHERE "source_id" = ANY(${missing}) AND "released_at" IS NULL ORDER BY "source_id", "kind", "key" FOR SHARE`;
    locked.forEach((row) => taken.add(row.source_id));
    reaching = await reachingHolds(tx, ref);
  }
  if (!item.universeHold && !heldBy(reaching)) {
    // Nobody holds it: what is left to ask a person about is a check that said no to what is published now (see isRefused)
    const refused = item.onDiscover
      ? await tx.discoverListing.findFirst({ where: { itemId, OR: [{ state: 'needs_changes', heldReason: { not: null } }, { state: 'cant_verify', reasonCode: 'secret_found' }] }, select: { id: true, epoch: true, reasonCode: true } })
      : null;
    return refused ? { listingId: refused.id, revision: refusalRevision(refused) } : null;
  }
  // A listing held back only because of how it was copied (a chain longer than the limit, no hold of anybody on it) has nothing a review could
  // lift: no case is made and nobody is paged. The maker is told why.
  if (!item.universeHold && reaching.rows.length === 0) throw new DiscoverError('not_reviewable', 409, 'This App cannot be listed because the chain of copies it comes from is too long. A review cannot change that.');
  const listing = await tx.discoverListing.findFirst({ where: { itemId }, orderBy: { updatedAt: 'desc' }, select: { id: true } });
  return listing ? { listingId: listing.id, revision: await holdRevision(tx, itemId, reaching) } : null;
}

/**
 * Universe takes an item off Discover (an upheld report, something a check let through): the version that is published now becomes "needs
 * changes" with a fixed reason, whatever it was, and a pending check for it can never land. The hold is on the ITEM, so it lasts through a
 * rename, a republish, a new version, and the setting turned off and on, until Universe releases it (releaseHold): the maker cannot undo it
 * and a new check cannot pass it. It reaches copies of a page and templates with the same content too (inheritedHold). The hold is on the whole
 * item, not on the version the listing names: Universe's tool should say so. Logged with who did it. Returns whether the listing it was asked
 * about is held now.
 */
export async function holdListing(listingId: string, reason: NeedsChangesReason, adminId: string, now: Date = new Date(), record?: RecordCaseAction, expect?: ExpectHold): Promise<boolean> {
  if (!isNeedsChangesReason(reason)) throw new DiscoverError('invalid_reason', 422, 'That is not a reason Discover knows.');
  const found = await prisma.discoverListing.findUnique({ where: { id: listingId }, select: { item: { select: { artifactId: true, brickTemplateId: true } } } });
  if (!found) throw new DiscoverError('not_found', 404, 'Not found.');
  const ref = refOf(found.item);
  const held = await prisma.$transaction(async (tx) => {
    await lockSubject(tx, ref);
    const listing = await tx.discoverListing.findUnique({ where: { id: listingId } });
    if (!listing) throw new DiscoverError('not_found', 404, 'Not found.');
    await expect?.(tx, listing.itemId);
    const item = await tx.discoverItem.update({ where: { id: listing.itemId }, data: { universeHold: reason } });
    await rememberHold(tx, ref, reason);
    await tx.discoverEvent.create({ data: { itemId: item.id, listingId: listing.id, kind: 'hold', actorId: adminId, data: { version: listing.versionNumber, reason } } });
    // The published version (if any) is held now, in this step. A Hold made from a request to look at a check's "no" marks that case below
    await reconcileDiscover(tx, ref, { now, actorId: adminId, keepReviews: true });
    await record?.(tx);
    const after = await tx.discoverListing.findUnique({ where: { id: listingId } });
    return after?.state === 'needs_changes';
  });
  // The copies of a page and the templates with the same content are held in steps of their own
  await afterCommit(reachOthers(ref, now, adminId));
  return held;
}

/**
 * Universe lifts its hold on the item (and the verdict on the listing it names): the published version is checked again (a new epoch), as if
 * it had just been published. A verdict a check gave to another version or title stays as it is. Called on a copy whose original is gone, it
 * lifts the hold that original left behind (the only way to lift it). Items the hold reached (copies, same-content Bricks) are brought in line
 * too, whatever this call answers, so asking again after a failure finishes the job.
 */
export async function releaseHold(listingId: string, adminId: string, askedNow?: Date, record?: RecordCaseAction, expect?: ExpectHold, scope: ReleaseScope = 'both', confirmOrphans?: ConfirmOrphans): Promise<boolean> {
  const found = await prisma.discoverListing.findUnique({ where: { id: listingId }, select: { item: { select: { artifactId: true, brickTemplateId: true } } } });
  if (!found) throw new DiscoverError('not_found', 404, 'Not found.');
  const ref = refOf(found.item);
  // The holds lifted here that came from an item that is gone: what they reached is brought in line too (every sibling, not just this one)
  const liftedRows: Array<{ kind: string; key: string }> = [];
  let releasedAt = askedNow ?? new Date();
  // The sources of holds that turned out, once their rows were taken, to belong to an item that is gone and was not in the set the step took: the step is written again with them in the set
  let widened: string[] = [];
  let released: boolean | null = null;
  for (let attempt = 0; released === null; attempt++) {
    try {
      released = await releaseOnce(ref, listingId, adminId, askedNow, widened, liftedRows, (at) => (releasedAt = at), record, expect, scope, confirmOrphans);
    } catch (error) {
      if (!(error instanceof WidenRelease)) throw error;
      if (attempt >= 4) throw new DiscoverError('busy', 409, 'Holds are being changed at this moment: try again.');
      widened = [...new Set([...widened, ...error.sources])];
    }
  }
  // Items the hold reached are brought in line too, whatever this call answers, so asking again after a failure finishes the job. A release that
  // released something raises a failure of that (the caller asks again); one that released nothing answers "not released" whatever the look finds
  if (released) await afterCommit(reachOthers(ref, releasedAt, adminId, liftedRows));
  else await reachOthers(ref, releasedAt, adminId, liftedRows).catch((error) => console.error('[Discover] Could not bring the items a hold reached in line after a release that released nothing:', error instanceof Error ? error.message : 'unknown'));
  return released;
}

/** Thrown inside a release when the rows it took are not all the holds of items that are gone: the step is written again with these sources taken too. */
/** What a release lifts: the item's own hold, the holds that reach it from items that are gone, or (the listing tool, a recovery) both. */
export type ReleaseScope = 'own' | 'orphans' | 'both';
/** Says whether these (sorted) sources are exactly the orphaned holds the caller was shown: asked of the set that is locked and about to be lifted. */
export type ConfirmOrphans = (sources: string[]) => boolean;

class WidenRelease extends Error {
  constructor(public sources: string[]) {
    super('widen');
  }
}

async function releaseOnce(ref: ItemRef, listingId: string, adminId: string, askedNow: Date | undefined, widened: string[], liftedRows: Array<{ kind: string; key: string }>, settled: (at: Date) => void, record?: RecordCaseAction, expect?: ExpectHold, scope: ReleaseScope = 'both', confirmOrphans?: ConfirmOrphans): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    liftedRows.length = 0;
    await lockSubject(tx, ref);
    // The moment of the release is taken HERE, when this step has the item's lock, not when it was asked for: it may have waited for a step that
    // committed an approval, or a hold row, meanwhile, and that approval must come out older than the release
    const now = askedNow ?? new Date();
    settled(now);
    const listing = await tx.discoverListing.findUnique({ where: { id: listingId } });
    if (!listing) return false;
    const item = await tx.discoverItem.findUniqueOrThrow({ where: { id: listing.itemId } });
    // What the caller says it looked at is still what is there, under the lock and before anything is written (a release for a hold that is not the one it saw changes nothing)
    await expect?.(tx, item.id);
    // Holds that reach it from an item that no longer exists: nobody else can lift those
    const orphansOf = () => orphanRows(tx, ref);
    const own = scope !== 'orphans' && item.universeHold !== null;
    // Everything an item that is gone left behind is released, not only the row that reached this item: its copies that were deleted before it
    // left rows of their own under the same source, and what those reached is held by nothing now. Rows of other sources stay.
    // All the rows are taken in ONE statement, in one order for every step that takes some (lockHoldRows), before any is marked.
    // A release that is only about the item's own hold (a case's) takes and lifts nothing else.
    const taken = scope === 'own' ? [ref.id] : [...new Set([ref.id, ...(await orphansOf()).map((row) => row.sourceId), ...widened])];
    await lockHoldRows(tx, taken);
    // The rows are looked at AGAIN now that they are held: another release of the same orphan hold (from a copy of the same page: it takes a
    // different item's lock) may have taken some and committed while this step waited, and a page may have been deleted meanwhile, which makes
    // its hold an orphan's that this step does not hold. The decision and the update are about the rows that are live in what is held: when
    // a source turned up that is not held, the step starts again with it taken too (it takes nothing it did not decide on)
    const orphans = scope === 'own' ? [] : await orphansOf();
    const gone = [...new Set(orphans.map((row) => row.sourceId))];
    if (gone.some((source) => !taken.includes(source))) throw new WidenRelease(gone);
    // What is lifted is what the caller was shown, judged on the very rows that are held now (a page deleted since the caller looked has joined
    // the set, and it is not theirs to lift): nothing is written and the caller looks again
    if (confirmOrphans && !confirmOrphans([...gone].sort())) throw new DiscoverError('changed', 409, 'The holds that reach this item changed. Look again.');
    // Nothing of this item's own to clear and nothing left that an item that is gone left behind: nothing is released, the clock does not
    // move and no release is logged
    // A release that is about the item's own hold (a case's, the source panel's) needs an ACTUAL own hold: a check's verdict kept on the listing
    // is not one, and nothing is logged, closed or acknowledged for it. Only the listing tool (scope 'both') also clears that verdict.
    if (!own && orphans.length === 0 && (scope !== 'both' || !listing.heldReason)) return false;
    if (own) await tx.discoverItem.update({ where: { id: item.id }, data: { universeHold: null } });
    // The release moves the clock one tick forward, after the rows are taken and before they are marked (the clock row stays locked until this
    // step commits, so two releases take their ticks one after the other, and a step that reads the clock before this commits reads a lower one)
    // A released hold keeps its row, with the time: what it reached must not go back to an approval older than this, even if the step that
    // brings it in line (below) fails or never runs
    const tick = await tickClock(tx);
    if (scope !== 'orphans') await tx.discoverHold.updateMany({ where: { sourceId: ref.id, releasedAt: null }, data: { releasedAt: now, releasedGen: tick } });
    for (const source of gone) {
      const rows = await tx.discoverHold.findMany({ where: { sourceId: source, releasedAt: null }, select: { kind: true, key: true } });
      await tx.discoverHold.updateMany({ where: { sourceId: source, releasedAt: null }, data: { releasedAt: now, releasedGen: tick } });
      liftedRows.push(...rows);
    }
    // The check engine's verdict (heldReason) is a decision of its own, kept under a human hold: a release of the hold alone leaves it to be restored
    // (reconcileDiscover), and only the listing tool, which says it lifts both, sends the listing for a fresh check
    if (listing.heldReason && scope === 'both') await tx.discoverListing.update({ where: { id: listing.id }, data: { heldReason: null } });
    await tx.discoverEvent.create({ data: { itemId: item.id, listingId: listing.id, kind: 'hold', actorId: adminId, data: { version: listing.versionNumber, released: true } } });
    await record?.(tx);
    // What was held comes back as a new question (a hold of another page that still reaches it holds it again)
    await reconcileDiscover(tx, ref, { now, actorId: adminId });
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
  secondShelfId: string | null;
  tags: string[];
}

export interface ListOptions {
  /** A shelf id, or "new" for everything that is On Discover, newest first. */
  shelf: string;
  /** Only what carries this tag. */
  tag?: string;
  limit?: number;
  /** Where the last page ended. */
  after?: { listedAt: Date; listingId: string } | null;
}

/**
 * The SQL that says a listing (alias l) is still about what its item allows now: the setting is on, the published version is the listed one, the
 * title shown is the title checked, and the item is open (an artifact: owned by a person, open by link or Public, its version there, not run out;
 * a template: shared with everyone, not stopped, its Brick not deleted, its current version), and the maker is not banned from everywhere.
 * Aliases: l listing, i item, a artifact, t template, b its Brick. Shared by the lists, the check queue and the sweep, so they never disagree.
 */
export function stillEligibleSql(now: Date): Prisma.Sql {
  return eligibleSql(now, true);
}

/**
 * The same, without the ban: what still ties a listing to its item, for the sweep. A ban hides an item (the lists, the check queue, the status)
 * and clears nothing, so the sweep never takes a listing off because of one; a version an older Orbit unpublished, renamed or moved still goes.
 */
function structurallyEligibleSql(now: Date): Prisma.Sql {
  return eligibleSql(now, false);
}

function eligibleSql(now: Date, withBan: boolean): Prisma.Sql {
  const banned = (who: Prisma.Sql): Prisma.Sql => (withBan ? Prisma.sql`AND NOT ${bannedSql(who, now)}` : Prisma.empty);
  return Prisma.sql`(
    (a."id" IS NOT NULL AND a."owner_id" IS NOT NULL AND a."open_scope" IN ('link', 'public') AND a."published_version" = l."version_number"
      ${banned(Prisma.sql`a."owner_id"`)}
      AND l."shown_title" = COALESCE(a."published_title", a."title")
      AND (a."expires_at" IS NULL OR a."expires_at" > ${now})
      AND EXISTS (SELECT 1 FROM "artifact_versions" v WHERE v."artifact_id" = a."id" AND v."number" = l."version_number")
      AND l."gate_gen" = COALESCE((SELECT g."gen" FROM "discover_gates" g WHERE g."kind" = 'artifact' AND g."subject_id" = a."id"), 0))
    OR (t."id" IS NOT NULL AND t."stopped_at" IS NULL AND t."audience" = 'everyone' AND t."current_version" = l."version_number" AND b."deleted_at" IS NULL
      ${banned(Prisma.sql`t."maker_id"`)}
      AND l."shown_title" = (SELECT tv."name" FROM "brick_template_versions" tv WHERE tv."template_id" = t."id" AND tv."number" = t."current_version")
      AND l."gate_gen" = COALESCE((SELECT g."gen" FROM "discover_gates" g WHERE g."kind" = 'brick_template' AND g."subject_id" = t."id"), 0)
        + COALESCE((SELECT g."gen" FROM "discover_gates" g WHERE g."kind" = 'bot' AND g."subject_id" = t."bot_id"), 0))
  )`;
}

/**
 * The SQL that says a hold row reaches the item (aliases as above): a page it was copied from (any depth) or a template with the same content has
 * a row in `discover_holds` that satisfies `pick`. With `tooDeep`, a chain longer than the limit or coming back to itself counts too (it fails closed).
 * Read straight from the holds, so a copy that has not been brought in line yet is still never listed or asked of the check engine.
 */
function reachedSql(pick: Prisma.Sql, tooDeep: boolean): Prisma.Sql {
  const deep = tooDeep
    ? Prisma.sql`
      UNION ALL
      SELECT 1 FROM up JOIN "artifacts" x ON x."id" = up."id" WHERE up."depth" + cardinality(x."copy_ancestors") > ${MAX_COPY_DEPTH}
      UNION ALL
      SELECT 1 FROM up WHERE up."depth" > ${MAX_COPY_DEPTH}
      UNION ALL
      SELECT 1 WHERE cardinality(a."copy_ancestors") > ${MAX_COPY_DEPTH}`
    : Prisma.empty;
  return Prisma.sql`(
    (a."id" IS NOT NULL AND EXISTS (
      WITH RECURSIVE up("id", "depth") AS (
        SELECT a."copied_from_id", 1 WHERE a."copied_from_id" IS NOT NULL
        UNION ALL
        SELECT x."copied_from_id", up."depth" + 1 FROM up JOIN "artifacts" x ON x."id" = up."id" WHERE x."copied_from_id" IS NOT NULL AND up."depth" <= ${MAX_COPY_DEPTH}
      )
      SELECT 1 FROM up JOIN "discover_holds" h ON h."kind" = 'artifact' AND h."key" = up."id" AND ${pick}
      UNION ALL
      SELECT 1 FROM "discover_holds" h WHERE h."kind" = 'artifact' AND h."key" = ANY(a."copy_ancestors") AND ${pick}
      UNION ALL
      -- a page it was copied from that has a list of its own (an older Orbit made this copy without one): everything above that page counts too
      SELECT 1 FROM up JOIN "artifacts" x ON x."id" = up."id" JOIN "discover_holds" h ON h."kind" = 'artifact' AND h."key" = ANY(x."copy_ancestors") AND ${pick}${deep}))
    OR (t."id" IS NOT NULL AND EXISTS (
      SELECT 1 FROM "brick_template_versions" hv JOIN "discover_holds" h ON h."kind" = 'content' AND h."key" = hv."content_hash" AND h."source_id" <> t."id" AND ${pick}
      WHERE hv."template_id" = t."id" AND hv."number" = t."current_version"))
  )`;
}

/**
 * The SQL that says no hold of Universe's holds the item (aliases as above): not held itself, and no hold that has not been released reaches it
 * (reachedSql, a chain too deep included).
 */
export function notHeldSql(): Prisma.Sql {
  return Prisma.sql`(i."universe_hold" IS NULL AND NOT ${reachedSql(Prisma.sql`h."released_at" IS NULL`, true)})`;
}

/**
 * The SQL that says the listing (alias l) is an approval, or a question, that is older than the release of a hold that reaches its item (its
 * tick, asked_gen, is lower than the tick of the release, released_gen: never a comparison of times): see releasedAfter (the same rule, for the
 * lists, the check queue and the sweep). Such a listing is never shown and never asked of the check engine;
 * reconcileDiscover makes it a new question.
 */
export function staleSql(): Prisma.Sql {
  return Prisma.sql`(l."state" IN ('on_discover', 'checking') AND ${reachedSql(Prisma.sql`h."released_at" IS NOT NULL AND COALESCE(h."released_gen", 1) > COALESCE(l."asked_gen", 0)`, false)})`;
}

/** Shared read guard for listings, card hydration and collection entries. Add projections, never loosen these checks. */
export function discoverListingSql(now: Date): Prisma.Sql {
  return Prisma.sql`
    FROM "discover_listings" l
    JOIN "discover_items" i ON i."id" = l."item_id" AND i."on_discover"
    LEFT JOIN "artifacts" a ON a."id" = i."artifact_id"
    LEFT JOIN "artifact_versions" pv ON pv.artifact_id=a.id AND pv.number=l.version_number
    LEFT JOIN "brick_templates" t ON t."id" = i."brick_template_id"
    LEFT JOIN "bots" b ON b."id" = t."bot_id"
    LEFT JOIN "discover_shelves" sh ON sh."id" = ${CHOSEN_SHELF_SQL} AND sh."retired_at" IS NULL
    LEFT JOIN "discover_shelves" sh2 ON sh2."id" = ${CHOSEN_SECOND_SQL} AND sh2."retired_at" IS NULL AND sh2."id" <> sh."id"
    WHERE l."state" = 'on_discover' AND l."listed_at" IS NOT NULL
      AND ${stillEligibleSql(now)}
      AND ${notHeldSql()}
      AND NOT ${staleSql()}`;
}

/** A category holds what has it as its main one or its second; a tag narrows that further. */
export function shelfClause(options: Pick<ListOptions, 'shelf' | 'tag'>): Prisma.Sql {
  const shelf = options.shelf === 'new' ? Prisma.empty : Prisma.sql`AND (sh."id" = ${options.shelf} OR sh2."id" = ${options.shelf})`;
  const tag = options.tag ? Prisma.sql`AND ${options.tag} = ANY(${CHOSEN_TAGS_SQL})` : Prisma.empty;
  return Prisma.sql`${shelf} ${tag}`;
}

/**
 * What is On Discover, newest first, for New or for one shelf. The item is read AGAIN here: a listing is shown only while its version is the
 * published one, the setting is on, and the item is open (an artifact: owned by a person, open by link or Public, its version there, not run
 * out; a template: shared with everyone, not stopped, its Brick not deleted, its current version). So a listing that ever outlived the step
 * that should have taken it off is still never shown. A retired shelf lists nothing; its items are in New.
 */
export async function listOnDiscover(options: ListOptions, now: Date = new Date(), filter: Prisma.Sql = Prisma.empty): Promise<{ items: ListedItem[]; next: { listedAt: Date; listingId: string } | null }> {
  const limit = Math.max(1, Math.min(options.limit ?? 24, 100));
  const onShelf = shelfClause(options);
  const after = options.after ? Prisma.sql`AND (l."listed_at", l."id") < (${options.after.listedAt}, ${options.after.listingId})` : Prisma.empty;
  const rows = await prisma.$queryRaw<Array<{ listing_id: string; artifact_id: string | null; brick_template_id: string | null; version_number: number; listed_at: Date; shelf_id: string | null; second_shelf_id: string | null; tags: string[] }>>(Prisma.sql`
    SELECT l."id" AS listing_id, i."artifact_id", i."brick_template_id", l."version_number", l."listed_at", sh."id" AS shelf_id, sh2."id" AS second_shelf_id, ${CHOSEN_TAGS_SQL} AS tags
    ${discoverListingSql(now)}
      ${onShelf}
      ${filter}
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
    secondShelfId: row.second_shelf_id,
    tags: row.tags,
  }));
  const last = page[page.length - 1];
  return { items, next: rows.length > limit && last ? { listedAt: last.listed_at, listingId: last.listing_id } : null };
}

/**
 * A copy may be restricted because of another page or a template with the same content.
 * For a super admin only, identify the separate listing to inspect. No case or identity
 * ever crosses between owners. A deleted source is the one exception releaseHold handles
 * at the copy itself.
 */
export async function reviewHoldSource(itemId: string): Promise<{ source: { id: string; shownTitle: string | null; holdGen: number } | null; orphan: string[] } | null> {
  // One snapshot: the listing shown and the hold count it is confirmed with describe the same hold, whoever replaces it while this runs
  return prisma.$transaction(async (tx) => {
    const item = await tx.discoverItem.findUnique({ where: { id: itemId } });
    if (!item || item.universeHold) return null;
    const ref = refOf(item);
    const { rows } = await reachingHolds(tx, ref);
    // Holds from items that are gone are lifted together, whatever else reaches the item; the first source that is still there is the one to
    // inspect. An appeal can be about both, so neither hides the other (the order the ids sort in decides nothing).
    const orphan = await orphanSources(tx, itemId);
    let source: { id: string; shownTitle: string | null; holdGen: number } | null = null;
    for (const sourceId of [...new Set(rows.map((row) => row.sourceId))].sort()) {
      const origin = await tx.discoverItem.findUnique({
        where: itemWhere({ kind: ref.kind, id: sourceId }),
        select: { id: true, universeHold: true, listings: { select: { id: true, shownTitle: true }, orderBy: { updatedAt: 'desc' }, take: 1 } },
      });
      if (!origin) continue; // gone: its hold is in the orphan set
      const listing = origin.universeHold ? origin.listings[0] : null;
      // holdGen: what the inspection panel saw of that hold, sent back with the release (see expectHoldCount)
      if (listing) source = { ...listing, holdGen: await tx.discoverEvent.count({ where: { itemId: origin.id, kind: 'hold' } }) };
      break;
    }
    return source || orphan.length ? { source, orphan } : null;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}
