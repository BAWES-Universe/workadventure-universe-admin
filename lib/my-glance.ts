import { prisma } from '@/lib/db';
import { SHARING_KEYS, shareRoomFromRows, type RoomAudience } from '@/lib/people-settings';

/** What the game's You says beside each line, so nobody has to open a page to know how it stands. Numbers only. */
export interface Glance {
  /** Worlds they have been to: as many as their passport has stamps. */
  worlds: number;
  apps: { connected: number; signedOut: number };
  aiKeys: { saved: number; stopped: number };
  /** Who sees which room they are in. */
  shareRoom: RoomAudience;
}

export async function myGlance(userId: string): Promise<Glance> {
  const [worlds, connected, signedOut, saved, stopped, rows] = await Promise.all([
    prisma.world.count({ where: { roomAccesses: { some: { userId } } } }),
    prisma.appConnection.count({ where: { ownerId: userId } }),
    prisma.appConnection.count({ where: { ownerId: userId, signInLostAt: { not: null } } }),
    prisma.botsAiProvider.count({ where: { ownerId: userId } }),
    prisma.botsAiProvider.count({ where: { ownerId: userId, downSince: { not: null } } }),
    prisma.userPreference.findMany({ where: { userId, key: { in: [...SHARING_KEYS] } }, select: { key: true, value: true } }),
  ]);
  return { worlds, apps: { connected, signedOut }, aiKeys: { saved, stopped }, shareRoom: shareRoomFromRows(rows) };
}
