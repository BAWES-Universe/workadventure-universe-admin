import { prisma } from '@/lib/db';

/**
 * Who someone may write to, or invite over, without asking first: their friends, and the people who are in a universe
 * with them. Anyone else can be asked to be a friend. A block, whoever set it, ends both.
 */
export async function reachableBy(viewerId: string, otherIds: string[]): Promise<Set<string>> {
  const others = [...new Set(otherIds)].filter((id) => id !== viewerId);
  if (!viewerId || others.length === 0) return new Set();
  const [friendships, joined, owned] = await Promise.all([
    prisma.friendship.findMany({
      where: {
        status: { in: ['accepted', 'blocked'] },
        OR: [
          { user1Id: viewerId, user2Id: { in: others } },
          { user2Id: viewerId, user1Id: { in: others } },
        ],
      },
      select: { user1Id: true, user2Id: true, status: true },
    }),
    prisma.universeMember.findMany({
      where: { userId: { in: [viewerId, ...others] } },
      select: { userId: true, universeId: true },
    }),
    // An owner is in their universe without a member's row.
    prisma.universe.findMany({ where: { ownerId: { in: [viewerId, ...others] } }, select: { id: true, ownerId: true } }),
  ]);
  const inUniverse = [
    ...joined.map((row) => ({ userId: row.userId, universeId: row.universeId })),
    ...owned.map((row) => ({ userId: row.ownerId, universeId: row.id })),
  ];
  const mine = new Set(inUniverse.filter((row) => row.userId === viewerId).map((row) => row.universeId));
  const reachable = new Set(inUniverse.filter((row) => row.userId !== viewerId && mine.has(row.universeId)).map((row) => row.userId));
  for (const row of friendships) {
    const other = row.user1Id === viewerId ? row.user2Id : row.user1Id;
    if (row.status === 'accepted') reachable.add(other);
    else reachable.delete(other);
  }
  return reachable;
}
