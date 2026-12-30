import { Prisma } from '@prisma/client';
import { prisma } from './db';

/**
 * "People you've met": who a signed-in player has shared a proximity bubble with.
 *
 * What is kept, and only this: one row per pair of signed-in players with the room of their latest bubble and when.
 * No messages, positions, durations or earlier meetings. Rows are deleted after MET_KEEP_DAYS days and when either
 * account is deleted. A Block deletes nothing and stops nothing here, so whom a request is taken from stays as it was:
 * it only leaves the other person off a list (`hiddenFromMet`). Guests are never recorded.
 */
export const MET_KEEP_DAYS = 90;

export function metCutoff(now: number = Date.now()): Date {
  return new Date(now - MET_KEEP_DAYS * 24 * 60 * 60 * 1000);
}

/** The pair's ids in storage order (as in Friendship). */
function pairOf(a: string, b: string): { user1Id: string; user2Id: string } {
  return a < b ? { user1Id: a, user2Id: b } : { user1Id: b, user2Id: a };
}

/** Holds one pair until the transaction ends, so two bubbles recorded at the same moment take turns. */
async function lockPair(tx: Prisma.TransactionClient, a: string, b: string): Promise<void> {
  const { user1Id, user2Id } = pairOf(a, b);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`people-met:${user1Id}:${user2Id}`}, 0))`;
}

/**
 * Holds these accounts until the transaction ends and returns the ids that still exist. Call it before touching a
 * meeting or friendship of theirs: an account deletion takes the account first and those rows after, so taking them in
 * the same order means the two wait for each other and never deadlock.
 */
export async function lockAccounts(tx: Prisma.TransactionClient, ids: string[]): Promise<Set<string>> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "users" WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR KEY SHARE`;
  return new Set(rows.map((row) => row.id));
}

/**
 * Whom a Block leaves off `meId`'s list of people met: anyone they blocked, either way of blocking, and the other person
 * of a People list Block whoever made it, as search does. Someone under another person's everyday Block is shown that
 * person as before: they are never told.
 */
export async function hiddenFromMet(meId: string): Promise<Set<string>> {
  const rows = await prisma.friendship.findMany({
    where: { status: 'blocked', OR: [{ user1Id: meId }, { user2Id: meId }] },
    select: { user1Id: true, user2Id: true },
  });
  const beside = await prisma.playerBlock.findMany({
    where: { OR: [{ blockerId: meId }, { blockedId: meId, kind: 'person' }] },
    select: { blockerId: true, blockedId: true },
  });
  return new Set([
    ...rows.map((row) => (row.user1Id === meId ? row.user2Id : row.user1Id)),
    ...beside.map((row) => (row.blockerId === meId ? row.blockedId : row.blockerId)),
  ]);
}

/** Keeps the latest bubble of `meId` with each of `otherIds`. Returns how many pairs were kept. */
export async function saveMet(meId: string, otherIds: string[], playUri: string): Promise<number> {
  if (otherIds.length === 0) return 0;
  const metAt = new Date();
  // Sorted, so two bubbles recorded at once take their pairs in one order and cannot hold each other up for good.
  const ordered = [...new Set(otherIds)].sort();
  return prisma.$transaction(async (tx) => {
    for (const otherId of ordered) await lockPair(tx, meId, otherId);
    // Someone whose account was deleted meanwhile is left out.
    const accounts = await lockAccounts(tx, [meId, ...ordered]);
    if (!accounts.has(meId)) return 0;
    const kept = ordered.filter((id) => accounts.has(id));
    for (const otherId of kept) {
      const pair = pairOf(meId, otherId);
      // A report that waited its turn never takes a meeting back to an older one. Updated first: a row the sweep is
      // about to delete is then either kept or written again.
      await tx.personMet.updateMany({ where: { ...pair, metAt: { lte: metAt } }, data: { playUri, metAt } });
      await tx.personMet.createMany({ data: [{ ...pair, playUri, metAt }], skipDuplicates: true });
    }
    return kept.length;
  });
}

/** Deletes every meeting past its time (see lib/people-met-sweep.ts). */
export async function forgetOldMet(now: number = Date.now()): Promise<number> {
  const { count } = await prisma.personMet.deleteMany({ where: { metAt: { lt: metCutoff(now) } } });
  return count;
}

/** For each of `otherIds` that `meId` has met and is still kept: where and when. */
export async function metWith(
  meId: string,
  otherIds: string[],
  within: Prisma.TransactionClient = prisma,
): Promise<Map<string, { playUri: string; metAt: Date }>> {
  const result = new Map<string, { playUri: string; metAt: Date }>();
  if (otherIds.length === 0) return result;
  const rows = await within.personMet.findMany({
    where: {
      metAt: { gte: metCutoff() },
      OR: [{ user1Id: meId, user2Id: { in: otherIds } }, { user2Id: meId, user1Id: { in: otherIds } }],
    },
    select: { user1Id: true, user2Id: true, playUri: true, metAt: true },
  });
  for (const row of rows) result.set(row.user1Id === meId ? row.user2Id : row.user1Id, { playUri: row.playUri, metAt: row.metAt });
  return result;
}
