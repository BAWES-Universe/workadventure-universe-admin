import { universesOf } from '@/lib/contact';
import { prisma } from '@/lib/db';
import { SHARING_KEYS, shareRoomFromRows, type RoomAudience } from '@/lib/people-settings';

/**
 * What the game server needs to say who is seen from outside a room, the same way Live now does (seenFromOutside in
 * lib/people-settings.ts). It keeps this to itself: no player is sent any of it.
 */
export interface RoomSharing {
  shareRoom: RoomAudience;
  /** The universes they belong to: two people who share one know each other. */
  universes: string[];
  /** Account uuids of the people they blocked. */
  hiddenFrom: string[];
}

/** Someone without an account has made no choice, and nobody outside knows them: they are only counted. */
export async function roomSharingOf(userId: string | null): Promise<RoomSharing> {
  if (userId === null) return { shareRoom: shareRoomFromRows([]), universes: [], hiddenFrom: [] };
  const [rows, universes, blocks] = await Promise.all([
    prisma.userPreference.findMany({ where: { userId, key: { in: [...SHARING_KEYS] } }, select: { key: true, value: true } }),
    universesOf([userId]),
    prisma.friendship.findMany({
      where: { status: 'blocked', requestedById: userId },
      select: { user1Id: true, user1: { select: { uuid: true } }, user2: { select: { uuid: true } } },
    }),
  ]);
  return {
    shareRoom: shareRoomFromRows(rows),
    universes: [...(universes.get(userId) ?? [])],
    hiddenFrom: blocks.map((row) => (row.user1Id === userId ? row.user2 : row.user1).uuid),
  };
}
