import { prisma } from '@/lib/db';

/**
 * Whether this account asked to be deleted and has not taken it back (Orbit #509). While it has, nothing of theirs runs or
 * spends. Kept apart from the rest of lib/account so the places that ask (keys, money, Apps) pull nothing else in.
 */
export async function isLeaving(userId: string): Promise<boolean> {
  return (await prisma.accountDeletion.findUnique({ where: { userId }, select: { userId: true } })) !== null;
}
