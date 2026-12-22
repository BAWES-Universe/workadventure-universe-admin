import type { Prisma } from '@prisma/client';
import { prisma } from './db';

/**
 * "People you've met": who a signed-in player has shared a proximity bubble with.
 *
 * What is kept, and only this: one row per pair of signed-in players with the room of their latest bubble and when.
 * No messages, positions, durations or earlier meetings. Rows are deleted after MET_KEEP_DAYS days, when either
 * account is deleted, and when either of the two blocks the other. Guests are never recorded.
 */
export const MET_KEEP_DAYS = 90;

export function metCutoff(now: number = Date.now()): Date {
  return new Date(now - MET_KEEP_DAYS * 24 * 60 * 60 * 1000);
}

/** The pair's ids in storage order (as in Friendship). */
function pairOf(a: string, b: string): { user1Id: string; user2Id: string } {
  return a < b ? { user1Id: a, user2Id: b } : { user1Id: b, user2Id: a };
}

/**
 * Holds one pair until the transaction ends, so a block and a bubble recorded at the same moment take turns: the
 * meeting is either kept first and deleted by the block, or finds the block already there.
 */
export async function lockPair(tx: Prisma.TransactionClient, a: string, b: string): Promise<void> {
  const { user1Id, user2Id } = pairOf(a, b);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`people-met:${user1Id}:${user2Id}`}, 0))`;
}

/** Keeps the latest bubble of `meId` with each of `otherIds`, never across a block. Returns how many pairs were kept. */
export async function saveMet(meId: string, otherIds: string[], playUri: string): Promise<number> {
  if (otherIds.length === 0) return 0;
  const metAt = new Date();
  // Sorted, so two bubbles recorded at once take their pairs in one order and cannot hold each other up for good.
  const ordered = [...new Set(otherIds)].sort();
  return prisma.$transaction(async (tx) => {
    for (const otherId of ordered) await lockPair(tx, meId, otherId);
    // Read once the pairs are held: a block made a moment ago is seen here.
    const blocked = await tx.friendship.findMany({
      where: { status: 'blocked', OR: [{ user1Id: meId }, { user2Id: meId }] },
      select: { user1Id: true, user2Id: true },
    });
    const blockedIds = new Set(blocked.map((row) => (row.user1Id === meId ? row.user2Id : row.user1Id)));
    const kept = ordered.filter((id) => !blockedIds.has(id));
    for (const otherId of kept) {
      const pair = pairOf(meId, otherId);
      await tx.personMet.upsert({
        where: { user1Id_user2Id: pair },
        create: { ...pair, playUri, metAt },
        update: { playUri, metAt },
      });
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
export async function metWith(meId: string, otherIds: string[]): Promise<Map<string, { playUri: string; metAt: Date }>> {
  const result = new Map<string, { playUri: string; metAt: Date }>();
  if (otherIds.length === 0) return result;
  const rows = await prisma.personMet.findMany({
    where: {
      metAt: { gte: metCutoff() },
      OR: [{ user1Id: meId, user2Id: { in: otherIds } }, { user2Id: meId, user1Id: { in: otherIds } }],
    },
    select: { user1Id: true, user2Id: true, playUri: true, metAt: true },
  });
  for (const row of rows) result.set(row.user1Id === meId ? row.user2Id : row.user1Id, { playUri: row.playUri, metAt: row.metAt });
  return result;
}

export async function forgetMet(a: string, b: string, within: Prisma.TransactionClient = prisma): Promise<void> {
  await within.personMet.deleteMany({ where: pairOf(a, b) });
}
