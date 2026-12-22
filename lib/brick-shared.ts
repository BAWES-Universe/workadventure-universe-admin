import { prisma } from '@/lib/db';

/**
 * Whether anyone but its holder has ever been in this Brick. It stays true after they are gone: what they wrote about how
 * it behaves may still be there, and the holder's own chat follows it.
 */
export async function hasBeenShared(botId: string): Promise<boolean> {
  return !!(await prisma.bot.findUnique({ where: { id: botId }, select: { sharedAt: true } }))?.sharedAt;
}
