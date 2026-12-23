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
  /** The first steps of a new person: which are done. Null once they hid them, here or in the game. */
  firstSteps: { room: boolean; invite: boolean; star: boolean } | null;
}

/** Orbit's own Get started is hidden with the same one (use-guidance-dismissed.ts). */
export const FIRST_STEPS_HIDDEN_KEY = 'guidance.dismissed.getStarted';
/** Sending a link leaves no trace of its own: the game says so when they copy or share one. */
export const LINK_SENT_KEY = 'guidance.dismissed.firstInvite';

const isHidden = (value: unknown) => typeof value === 'object' && value !== null && (value as { hidden?: unknown }).hidden === true;

export async function myGlance(userId: string): Promise<Glance> {
  const [worlds, connected, signedOut, saved, stopped, rows, room, sent, star] = await Promise.all([
    prisma.world.count({ where: { roomAccesses: { some: { userId } } } }),
    prisma.appConnection.count({ where: { ownerId: userId } }),
    prisma.appConnection.count({ where: { ownerId: userId, signInLostAt: { not: null } } }),
    prisma.botsAiProvider.count({ where: { ownerId: userId } }),
    prisma.botsAiProvider.count({ where: { ownerId: userId, downSince: { not: null } } }),
    prisma.userPreference.findMany({ where: { userId, key: { in: [...SHARING_KEYS, FIRST_STEPS_HIDDEN_KEY, LINK_SENT_KEY] } }, select: { key: true, value: true } }),
    prisma.room.findFirst({ where: { world: { universe: { ownerId: userId } } }, select: { id: true } }),
    prisma.membershipInvitation.findFirst({ where: { invitedByUserId: userId }, select: { id: true } }),
    prisma.favorite.findFirst({ where: { userId, roomId: { not: null } }, select: { id: true } }),
  ]);
  const guidance = (key: string) => isHidden(rows.find((row) => row.key === key)?.value);
  return {
    worlds,
    apps: { connected, signedOut },
    aiKeys: { saved, stopped },
    shareRoom: shareRoomFromRows(rows),
    firstSteps: guidance(FIRST_STEPS_HIDDEN_KEY) ? null : { room: room !== null, invite: sent !== null || guidance(LINK_SENT_KEY), star: star !== null },
  };
}
