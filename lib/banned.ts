/**
 * A ban takes the sight of a world away with the door to it: a banned member is shown nothing of it that somebody who
 * is not a member would not be, and manages nothing in it.
 */
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';

interface Membership {
  userId: string;
  worldId: string;
  world?: { universeId: string } | null;
}

interface CurrentBan {
  worldId: string | null;
  universeId: string | null;
}

/** What the bans in force on somebody take from them in one universe: some of its worlds, or all of it. */
export interface BanReach {
  all: boolean;
  worlds: ReadonlySet<string>;
}

export function banReach(bans: CurrentBan[], universeId: string): BanReach {
  return {
    all: bans.some((ban) => !ban.worldId && (!ban.universeId || ban.universeId === universeId)),
    worlds: new Set(bans.flatMap((ban) => (ban.worldId ? [ban.worldId] : []))),
  };
}

/** The bans in force on these accounts. */
export function currentBans(userIds: string[], db: Pick<Prisma.TransactionClient, 'ban'> = prisma) {
  return db.ban.findMany({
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

/** Whether a ban is in force for this account in this world. It takes away what the account may manage there, too. */
export async function isBannedFrom(userId: string, worldId: string): Promise<boolean> {
  const bans = await currentBans([userId]);
  if (bans.some((ban) => (ban.worldId ? ban.worldId === worldId : !ban.universeId))) return true;
  const universes = bans.flatMap((ban) => (!ban.worldId && ban.universeId ? [ban.universeId] : []));
  if (universes.length === 0) return false;
  const world = await prisma.world.findUnique({ where: { id: worldId }, select: { universeId: true } });
  return !!world && universes.includes(world.universeId);
}

/** As isBannedFrom, for the world a room is in. The universe's owner is never kept out. */
export async function isBannedFromRoom(userId: string, roomId: string): Promise<boolean> {
  const bans = await currentBans([userId]);
  if (bans.length === 0) return false;
  const room = await prisma.room.findUnique({
    where: { id: roomId },
    select: { world: { select: { id: true, universeId: true, universe: { select: { ownerId: true } } } } },
  });
  if (!room || room.world.universe.ownerId === userId) return false;
  const reach = banReach(bans, room.world.universeId);
  return reach.all || reach.worlds.has(room.world.id);
}

/** The worlds this account is banned from, as a database filter; null when there are none. */
export async function bannedWorlds(userId: string): Promise<Prisma.WorldWhereInput | null> {
  const bans = await currentBans([userId]);
  if (bans.length === 0) return null;
  if (bans.some((ban) => !ban.worldId && !ban.universeId)) return { id: { not: '' } };
  return {
    OR: [
      { id: { in: bans.flatMap((ban) => (ban.worldId ? [ban.worldId] : [])) } },
      { universeId: { in: bans.flatMap((ban) => (!ban.worldId && ban.universeId ? [ban.universeId] : [])) } },
    ],
  };
}
