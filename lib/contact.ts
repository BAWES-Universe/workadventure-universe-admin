import { prisma } from '@/lib/db';

/**
 * Who someone may write to, or invite over, without asking first: their friends, the people who are in a universe with
 * them, and the ones who said yes to a message (lib/chat-requests.ts), whichever of the two sent it. Anyone else can be
 * asked once. A block, whoever set it, ends all of it.
 */
export async function reachableBy(viewerId: string, otherIds: string[]): Promise<Set<string>> {
  const others = [...new Set(otherIds)].filter((id) => id !== viewerId);
  if (!viewerId || others.length === 0) return new Set();
  const [friendships, joined, owned, chats] = await Promise.all([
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
    prisma.chatRequest.findMany({
      where: {
        status: 'accepted',
        OR: [
          { fromId: viewerId, toId: { in: others } },
          { toId: viewerId, fromId: { in: others } },
        ],
      },
      select: { fromId: true, toId: true },
    }),
  ]);
  const inUniverse = [
    ...joined.map((row) => ({ userId: row.userId, universeId: row.universeId })),
    ...owned.map((row) => ({ userId: row.ownerId, universeId: row.id })),
  ];
  const mine = new Set(inUniverse.filter((row) => row.userId === viewerId).map((row) => row.universeId));
  const reachable = new Set(inUniverse.filter((row) => row.userId !== viewerId && mine.has(row.universeId)).map((row) => row.userId));
  for (const row of chats) reachable.add(row.fromId === viewerId ? row.toId : row.fromId);
  for (const row of friendships) {
    const other = row.user1Id === viewerId ? row.user2Id : row.user1Id;
    if (row.status === 'accepted') reachable.add(other);
    else reachable.delete(other);
  }
  return reachable;
}

/** Of these people, the ones with a block between them and `meId`: whoever set it, or only the ones `meId` did. */
export async function blockedWith(meId: string, others: string[], onlyMine = false): Promise<Set<string>> {
  if (others.length === 0) return new Set();
  const rows = await prisma.friendship.findMany({
    where: {
      status: 'blocked',
      ...(onlyMine ? { requestedById: meId } : {}),
      OR: [
        { user1Id: meId, user2Id: { in: others } },
        { user2Id: meId, user1Id: { in: others } },
      ],
    },
    select: { user1Id: true, user2Id: true },
  });
  return new Set(rows.map((row) => (row.user1Id === meId ? row.user2Id : row.user1Id)));
}

/**
 * The same rule for people known by their chat address, and which of them you blocked. One that nobody here has is in
 * neither list, and so is one who blocked you: that is not told.
 */
export async function whoMayWrite(meId: string, chatIds: string[]): Promise<{ reachable: string[]; blocked: string[] }> {
  const people = await prisma.user.findMany({
    where: { matrixChatId: { in: [...new Set(chatIds)] }, isGuest: false },
    select: { id: true, matrixChatId: true },
  });
  const ids = people.map((person) => person.id);
  const [reachable, blocked] = await Promise.all([reachableBy(meId, ids), blockedWith(meId, ids, true)]);
  const addresses = (of: Set<string>) => people.flatMap((person) => (of.has(person.id) && person.matrixChatId ? [person.matrixChatId] : []));
  return { reachable: addresses(reachable), blocked: addresses(blocked) };
}
