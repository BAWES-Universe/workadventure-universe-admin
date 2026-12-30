import { prisma } from '@/lib/db';

/**
 * Whether this account asked to be deleted and has not taken it back (Orbit #509). While it has, nothing of theirs runs or
 * spends. Kept apart from the rest of lib/account so the places that ask (keys, money, Apps) pull nothing else in.
 */
export async function isLeaving(userId: string): Promise<boolean> {
  return (await prisma.accountDeletion.findUnique({ where: { userId }, select: { userId: true } })) !== null;
}

/**
 * For the few places that read a session themselves: whether it may still be used. Not once a deletion was asked for, and a
 * session made before that stays over after "Keep my account".
 */
export function sessionClosed(session: { createdAt: number }, user: { sessionsEndedAt?: Date | null; accountDeletion?: object | null }): boolean {
  return !!user.accountDeletion || !!(user.sessionsEndedAt && session.createdAt < user.sessionsEndedAt.getTime());
}
