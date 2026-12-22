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

/** Keeps the latest bubble of `meId` with each of `otherIds`, and drops everything past its time. */
export async function saveMet(meId: string, otherIds: string[], playUri: string): Promise<void> {
  const metAt = new Date();
  for (const otherId of otherIds) {
    const pair = pairOf(meId, otherId);
    await prisma.personMet.upsert({
      where: { user1Id_user2Id: pair },
      create: { ...pair, playUri, metAt },
      update: { playUri, metAt },
    });
  }
  await prisma.personMet.deleteMany({ where: { metAt: { lt: metCutoff() } } });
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

export async function forgetMet(a: string, b: string): Promise<void> {
  await prisma.personMet.deleteMany({ where: pairOf(a, b) });
}
