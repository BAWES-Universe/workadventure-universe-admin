import * as Sentry from '@sentry/nextjs';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { ArtifactError, isOpenByLink } from '@/lib/artifacts';
import type { Context, Person } from '@/lib/artifact-service';
import { libraryAccess, loadForMember, resolveUser, updateTeamCopy, type SharedState } from '@/lib/library-service';

/**
 * The Library follows Publish. An item takes each version its maker publishes, through the same step and the same guards as the
 * maker's own Update: only what they asked for themselves, never a page Universe removed, within the version limit, and only
 * while they are a member. Following is asked for once per item (items added from now on start with it) and ends by itself when
 * the maker leaves: the team keeps the last version, also if the maker joins again later.
 */

const notFound = () => new ArtifactError('not_found', 404, 'No such Library item.');

/** How often one item is tried when another write gets there first. */
const ATTEMPTS = 3;

/** Is the maker still the unbroken member they were when the item began to follow them? */
export async function follows(item: { universeId: string; addedById: string | null; followsSince: Date | null }, userId: string, now: Date, db: Prisma.TransactionClient = prisma): Promise<boolean> {
  if (!item.followsSince || item.addedById !== userId || !(await libraryAccess(item.universeId, userId, now, db))) return false;
  const universe = await db.universe.findUnique({ where: { id: item.universeId }, select: { ownerId: true, ownerSince: true } });
  // Its owner since before then (no date: since they made it). Ownership got later does not bring back a follow that ended
  if (universe?.ownerId === userId && (!universe.ownerSince || universe.ownerSince <= item.followsSince)) return true;
  const member = await db.universeMember.findUnique({ where: { universeId_userId: { universeId: item.universeId, userId } }, select: { joinedAt: true } });
  return !!member && member.joinedAt <= item.followsSince;
}

/** What a write made because an item follows is held to: it follows still, from the same moment, by the same unbroken member. */
function stillFollowing(item: { universeId: string; addedById: string | null; followsSince: Date | null }, userId: string, now: Date) {
  return { since: item.followsSince as Date, check: (tx: Prisma.TransactionClient) => follows(item, userId, now, tx) };
}

/**
 * The version an item that starts following takes now: the published one while the link shows a fixed version, else the
 * latest, as the maker's own Update would take.
 */
export function versionToShare(source: SharedState): number {
  return isOpenByLink(source) && !source.followsLatest && source.publishedVersion !== null ? source.publishedVersion : source.latestVersion;
}

/**
 * The maker says "Keep it updated": an item that is behind takes that version now, through the same guards as any update, and
 * one that holds it or a newer one stays as it is. Either way it follows each publish from then on. A guard that refuses leaves the item as it was, not following, and says why. Asking again changes nothing.
 */
export function followTeamCopy(itemId: string, person: Person, timeZone?: string, ctx?: Context): Promise<{ follows: true }> {
  return inTurn(itemId, () => startFollowing(itemId, person, timeZone, ctx));
}

/** The last yes asked for each item, while it is being acted on. Per process, like the server it runs in. */
const asking = new Map<string, Promise<unknown>>();

/**
 * One yes at a time for an item: the mark is written before the version is carried in, so a second yes that read it meanwhile
 * would answer "follows" for one that may still be refused and taken back.
 */
async function inTurn<T>(itemId: string, work: () => Promise<T>): Promise<T> {
  const mine = (asking.get(itemId) ?? Promise.resolve()).catch(() => undefined).then(work);
  asking.set(itemId, mine);
  try {
    return await mine;
  } finally {
    if (asking.get(itemId) === mine) asking.delete(itemId);
  }
}

async function startFollowing(itemId: string, person: Person, timeZone?: string, ctx?: Context): Promise<{ follows: true }> {
  const now = ctx?.now ?? new Date();
  const { item, who } = await loadForMember(itemId, person, now);
  if (item.withdrawnAt) throw notFound();
  if (item.addedById !== who.id) throw new ArtifactError('maker_only', 403, 'Only the person who added it can decide this.');
  if (await follows(item, who.id, now)) return { follows: true };
  const source = item.sourceArtifactId ? await prisma.artifact.findUnique({ where: { id: item.sourceArtifactId } }) : null;
  if (!source || source.ownerId !== who.id) throw new ArtifactError('original_gone', 422, 'The original is not there any more, so there is nothing to update from.');
  const taking = { itemId: item.id, artifactId: source.id, person, timeZone };
  // The yes is written down first, so that a choice made after it (taken out, added back without following) takes it away again.
  // Only onto the item as it was when the maker said yes, and only while they are still the member who asked, in the one
  // statement: after leaving and joining again meanwhile, `follows` would refuse a mark from before
  const marked = await prisma.libraryItem.updateMany({
    where: { id: item.id, withdrawnAt: null, updatedAt: item.updatedAt, universe: { OR: [{ ownerId: who.id }, { members: { some: { userId: who.id, joinedAt: { lte: now } } } }] } },
    data: { followsSince: now },
  });
  if (marked.count !== 1) {
    // Still here to them, so it changed at that moment: asking again starts from what is there now
    const left = await loadForMember(item.id, person, now);
    if (!left.item.withdrawnAt) throw new ArtifactError('stale_version', 409, 'This changed at the same moment; try again.');
    throw notFound();
  }
  try {
    await takeShared(taking, ctx, stillFollowing({ ...item, followsSince: now }, who.id, now));
  } catch (error) {
    // Refused: nothing follows. Only this yes is taken back, never a later one
    await prisma.libraryItem.updateMany({ where: { id: item.id, followsSince: now }, data: { followsSince: null } });
    throw error;
  }
  // Taken out, or chosen again, while the version was on its way: the answer does not say it follows
  if (!(await prisma.libraryItem.findFirst({ where: { id: item.id, withdrawnAt: null, followsSince: now }, select: { id: true } }))) throw notFound();
  return { follows: true };
}

/** Which version of the original an item holds now, and under which of its own numbers. */
async function heldBy(itemId: string): Promise<{ teamVersion: number; sourceVersion: number | null } | null> {
  const item = await prisma.libraryItem.findUnique({ where: { id: itemId }, select: { latestVersion: true } });
  if (!item) return null;
  const version = await prisma.libraryItemVersion.findUnique({ where: { itemId_number: { itemId, number: item.latestVersion } }, select: { sourceVersion: true } });
  return { teamVersion: item.latestVersion, sourceVersion: version?.sourceVersion ?? null };
}

/**
 * Brings one item to the version its maker has out, never to one they have moved past: the write is made only while that is
 * still the version, and another try reads it again. An item that holds that version or a newer one is left as it is: the
 * maker may have put a newer one there by hand than the one they have out.
 */
async function takeShared(input: { itemId: string; artifactId: string; person: Person; timeZone?: string }, ctx?: Context, following?: ReturnType<typeof stillFollowing>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const source = await prisma.artifact.findUnique({ where: { id: input.artifactId } });
    if (!source) throw new ArtifactError('original_gone', 422, 'The original is not there any more, so there is nothing to update from.');
    const version = versionToShare(source);
    const held = await heldBy(input.itemId);
    if (held?.sourceVersion != null && held.sourceVersion >= version) return;
    try {
      await updateTeamCopy({ itemId: input.itemId, person: input.person, version, teamVersion: held?.teamVersion, timeZone: input.timeZone }, ctx, { stillShared: versionToShare, following });
      return;
    } catch (error) {
      const code = error instanceof ArtifactError ? error.code : undefined;
      if (code === 'already_current') return;
      if ((code !== 'superseded' && code !== 'stale_version') || attempt >= ATTEMPTS) throw error;
    }
  }
}

export interface FollowedPlace {
  itemId: string;
  universeId: string;
  /** The team's name, to say which one. */
  name: string;
  /**
   * updated: it has the published version now. current: it had it already. refused: a rule kept the version it has (`reason`
   * says which; trying again changes nothing until that changes). failed: something broke; updating this one item may work.
   */
  result: 'updated' | 'current' | 'refused' | 'failed';
  reason?: string;
}

export interface FollowReceipt {
  /**
   * `places` names every Library that follows this artifact, with what became of each. False: that could not be found out (the
   * lookup failed, or a later publish took over), so an empty or short list says nothing about the Libraries left out of it.
   */
  complete: boolean;
  places: FollowedPlace[];
}

/** Answers of the update that mean "try again", not "no". */
const PASSING = new Set(['busy', 'stale_version', 'too_slow']);

/**
 * Brings every item that follows this artifact to the version that was just published, one at a time, and says what happened to
 * each. It never throws: the publish has happened, whatever becomes of the Libraries. What could not be found out is said as such.
 */
export async function followPublish(input: { artifactId: string; version: number; person: Person; timeZone?: string }, ctx?: Context): Promise<FollowReceipt> {
  const now = ctx?.now ?? new Date();
  const places: FollowedPlace[] = [];
  let complete = false;
  try {
    const who = await resolveUser(input.person);
    if (!who) return { complete, places };
    const items = await prisma.libraryItem.findMany({
      where: { sourceArtifactId: input.artifactId, addedById: who.id, withdrawnAt: null, followsSince: { not: null } },
      select: { id: true, universeId: true, addedById: true, followsSince: true, latestVersion: true, universe: { select: { name: true } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    let superseded = false;
    for (const item of items) {
      const place = { itemId: item.id, universeId: item.universeId, name: item.universe.name };
      for (let attempt = 1; ; attempt++) {
        try {
          // Read again on another try: its maker may have taken it out, or stopped it following, in between
          const mark = attempt === 1 ? item : await prisma.libraryItem.findFirst({ where: { id: item.id, withdrawnAt: null }, select: { universeId: true, addedById: true, followsSince: true } });
          if (!mark || !(await follows(mark, who.id, now))) break;
          await updateTeamCopy({ itemId: item.id, person: input.person, version: input.version, timeZone: input.timeZone }, ctx, { whilePublished: true, following: stillFollowing(mark, who.id, now) });
          places.push({ ...place, result: 'updated' });
        } catch (error) {
          const code = error instanceof ArtifactError ? error.code : undefined;
          // A later publish has taken over, and says what became of this item
          if (code === 'superseded') {
            superseded = true;
            break;
          }
          // A second tap may have done it a moment ago
          if (code === 'already_current' || (code === 'stale_version' && (await hasVersion(item.id, input.version).catch(() => false)))) places.push({ ...place, result: 'current' });
          // An earlier publish wrote while this one was on its way: go again from what is there now
          else if (code === 'stale_version' && attempt < ATTEMPTS) continue;
          else if (code && !PASSING.has(code)) places.push({ ...place, result: 'refused', reason: code });
          else {
            if (!code) Sentry.captureException(error, { tags: { area: 'library', route: 'followPublish' } });
            places.push({ ...place, result: 'failed' });
          }
        }
        break;
      }
    }
    complete = !superseded;
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'library', route: 'followPublish' } });
  }
  return { complete, places };
}

async function hasVersion(itemId: string, sourceVersion: number): Promise<boolean> {
  const item = await prisma.libraryItem.findUnique({ where: { id: itemId }, select: { latestVersion: true } });
  if (!item) return false;
  const current = await prisma.libraryItemVersion.findUnique({ where: { itemId_number: { itemId, number: item.latestVersion } }, select: { sourceVersion: true } });
  return current?.sourceVersion === sourceVersion;
}
