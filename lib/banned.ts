/**
 * A ban takes the sight of a world away with the door to it: a banned member is told the name of nothing in it that
 * somebody who is not a member would not be told.
 */
import { prisma } from '@/lib/db';

interface Membership {
  userId: string;
  worldId: string;
  world?: { universeId: string } | null;
}

/** The bans in force on these accounts. */
function currentBans(userIds: string[]) {
  return prisma.ban.findMany({
    where: { userId: { in: userIds }, isActive: true, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
    select: { userId: true, worldId: true, universeId: true },
  });
}

/** These world memberships, less those a current ban covers: a ban from the world, from its universe or from everywhere. */
export async function withoutBanned<T extends Membership>(memberships: T[]): Promise<T[]> {
  if (memberships.length === 0) return memberships;
  const bans = await currentBans([...new Set(memberships.map((membership) => membership.userId))]);
  if (bans.length === 0) return memberships;
  return memberships.filter(
    (membership) =>
      !bans.some(
        (ban) =>
          ban.userId === membership.userId &&
          (ban.worldId ? ban.worldId === membership.worldId : !ban.universeId || ban.universeId === membership.world?.universeId),
      ),
  );
}
