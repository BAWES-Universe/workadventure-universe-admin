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
export async function followTeamCopy(itemId: string, person: Person, timeZone?: string, ctx?: Context): Promise<{ follows: true }> {
  const now = ctx?.now ?? new Date();
  const { item, who } = await loadForMember(itemId, person, now);
  if (item.withdrawnAt) throw notFound();
  if (item.addedById !== who.id) throw new ArtifactError('maker_only', 403, 'Only the person who added it can decide this.');
  // A mark already there may be another yes still being acted on (here or on another server), which may yet be refused and taken
  // back: this one carries the version in itself, or finds it there, before it says the item follows
  const marking = !(await follows(item, who.id, now));
  const source = item.sourceArtifactId ? await prisma.artifact.findUnique({ where: { id: item.sourceArtifactId } }) : null;
  if (!source || source.ownerId !== who.id) throw new ArtifactError('original_gone', 422, 'The original is not there any more, so there is nothing to update from.');
  const taking = { itemId: item.id, artifactId: source.id, person, timeZone };
  const since = marking ? now : (item.followsSince as Date);
  if (marking) {
    // The yes is written down first, so that a choice made after it (taken out, added back without following) takes it away again.
    // Only onto the item as it was when the maker said yes, and only while they are still the member who asked, in the one
    // statement: after leaving and joining again meanwhile, `follows` would refuse a mark from before
    const marked = await prisma.libraryItem.updateMany({
      where: { id: item.id, withdrawnAt: null, updatedAt: item.updatedAt, universe: { OR: [{ ownerId: who.id }, { members: { some: { userId: who.id, joinedAt: { lte: now } } } }] } },
      // The item's own date of change is set with the mark: while it stays the same, nothing has relied on this mark
      data: { followsSince: now, updatedAt: now },
    });
    if (marked.count !== 1) {
      // Still here to them, so it changed at that moment: asking again starts from what is there now
      const left = await loadForMember(item.id, person, now);
      if (!left.item.withdrawnAt) throw new ArtifactError('stale_version', 409, 'This changed at the same moment; try again.');
      throw notFound();
    }
  }
  try {
    await takeShared(taking, ctx, stillFollowing({ ...item, followsSince: since }, who.id, now));
  } catch (error) {
    // Refused: nothing follows. Only a mark this yes wrote is taken back, never a later one, nor one another yes has relied on
    if (!marking || !(await takeBack(item.id, source.id, now))) throw error;
  }
  if (!(await confirm(item.id, who.id, since, now))) {
    // Taken out, left, or chosen again while the version was on its way: the answer does not say it follows
    const left = await loadForMember(item.id, person, now);
    if (!left.item.withdrawnAt) throw new ArtifactError('stale_version', 409, 'This changed at the same moment; try again.');
    throw notFound();
  }
  return { follows: true };
}

/**
 * Before a yes is answered: the item follows from its mark, by the member who has been one since. A mark that no longer holds is
 * removed. One that does is relied on from here, and that is written on the item (with its row held), so that an earlier yes
 * refused from now on leaves it.
 */
async function confirm(itemId: string, userId: string, since: Date, now: Date): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "library_items" WHERE "id" = ${itemId} FOR UPDATE`;
    const item = await tx.libraryItem.findFirst({ where: { id: itemId, withdrawnAt: null, followsSince: since }, select: { universeId: true, addedById: true, followsSince: true, updatedAt: true } });
    if (!item) return false;
    if (!(await follows(item, userId, now, tx))) {
      await tx.libraryItem.updateMany({ where: { id: itemId, followsSince: since }, data: { followsSince: null } });
      return false;
    }
    await tx.libraryItem.updateMany({ where: { id: itemId }, data: { updatedAt: new Date(Math.max(Date.now(), item.updatedAt.getTime() + 1)) } });
    return true;
  });
}

/**
 * Takes back the mark of a yes that was refused. True when it stays because the item holds the version after all, carried in
 * meanwhile. The mark also stays when something has relied on it or changed the item since it was written (`confirm`). The
 * item's row is held while this is looked at, so such a write is either seen here or finds the mark gone and is not made.
 */
async function takeBack(itemId: string, artifactId: string, since: Date): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "library_items" WHERE "id" = ${itemId} FOR UPDATE`;
    const source = await tx.artifact.findUnique({ where: { id: artifactId } });
    const held = await heldBy(itemId, tx);
    if (source && held?.sourceVersion != null && held.sourceVersion >= versionToShare(source)) return true;
    await tx.libraryItem.updateMany({ where: { id: itemId, followsSince: since, updatedAt: since }, data: { followsSince: null } });
    return false;
  });
}

/** Which version of the original an item holds now, and under which of its own numbers. */
async function heldBy(itemId: string, db: Prisma.TransactionClient = prisma): Promise<{ teamVersion: number; sourceVersion: number | null } | null> {
  const item = await db.libraryItem.findUnique({ where: { id: itemId }, select: { latestVersion: true } });
  if (!item) return null;
  const version = await db.libraryItemVersion.findUnique({ where: { itemId_number: { itemId, number: item.latestVersion } }, select: { sourceVersion: true } });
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
