import { getContactLimits } from '@/lib/contact-limits';
import { prisma } from '@/lib/db';

/** How someone stands with each of a list of people. A block, whoever set it, takes a person out of all of it. */
export interface Standing {
  friends: Set<string>;
  /** Friends, and people in a universe with them: they see each other's names from outside a room (lib/people-settings.ts). */
  known: Set<string>;
  /** Friends, and people in a universe with them that is not too big: they may ask each other over. */
  invitable: Set<string>;
  /** Those, and the ones who said yes to a message (lib/chat-requests.ts): they may write to each other. That yes is for writing only. */
  reachable: Set<string>;
  blocked: Set<string>;
}

/** The universes each of these people belongs to. An owner is in theirs without a member's row. */
export async function universesOf(userIds: string[]): Promise<Map<string, Set<string>>> {
  const [joined, owned] = await Promise.all([
    prisma.universeMember.findMany({ where: { userId: { in: userIds } }, select: { userId: true, universeId: true } }),
    prisma.universe.findMany({ where: { ownerId: { in: userIds } }, select: { id: true, ownerId: true } }),
  ]);
  const universes = new Map(userIds.map((id): [string, Set<string>] => [id, new Set()]));
  for (const { userId, universeId } of joined) universes.get(userId)?.add(universeId);
  for (const { id, ownerId } of owned) universes.get(ownerId)?.add(id);
  return universes;
}

/** Of these universes, the ones with more members than a super admin set: in there, members ask before they write. */
async function tooBig(universeIds: string[]): Promise<Set<string>> {
  if (universeIds.length === 0) return new Set();
  const { bigUniverse } = await getContactLimits();
  if (bigUniverse === null) return new Set();
  const counts = await prisma.universeMember.groupBy({ by: ['universeId'], where: { universeId: { in: universeIds } }, _count: { _all: true } });
  return new Set(counts.filter(({ _count }) => _count._all > bigUniverse).map(({ universeId }) => universeId));
}

export async function standingWith(viewerId: string, otherIds: string[]): Promise<Standing> {
  const standing: Standing = { friends: new Set(), known: new Set(), invitable: new Set(), reachable: new Set(), blocked: new Set() };
  const others = [...new Set(otherIds)].filter((id) => id !== viewerId);
  if (!viewerId || others.length === 0) return standing;
  const [friendships, universes, chats] = await Promise.all([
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
    universesOf([viewerId, ...others]),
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
  for (const row of friendships) {
    (row.status === 'accepted' ? standing.friends : standing.blocked).add(row.user1Id === viewerId ? row.user2Id : row.user1Id);
  }
  const mine = universes.get(viewerId) ?? new Set();
  const shared = new Map(others.map((id) => [id, [...(universes.get(id) ?? [])].filter((universe) => mine.has(universe))]));
  const big = await tooBig([...new Set([...shared.values()].flat())]);
  const saidYes = new Set(chats.map((row) => (row.fromId === viewerId ? row.toId : row.fromId)));
  for (const id of others) {
    if (standing.blocked.has(id)) continue;
    const together = shared.get(id) ?? [];
    const friend = standing.friends.has(id);
    const invitable = friend || together.some((universe) => !big.has(universe));
    if (friend || together.length > 0) standing.known.add(id);
    if (invitable) standing.invitable.add(id);
    if (invitable || saidYes.has(id)) standing.reachable.add(id);
  }
  return standing;
}

/** Who someone may write to without asking first. Anyone else can be asked once. */
export const reachableBy = async (viewerId: string, otherIds: string[]): Promise<Set<string>> => (await standingWith(viewerId, otherIds)).reachable;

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
