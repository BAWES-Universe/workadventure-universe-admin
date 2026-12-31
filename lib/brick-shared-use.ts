import { prisma } from '@/lib/db';
import { sharedWithMe } from '@/lib/brick-members';

/** How far back the Usage page counts a person's replies on each shared Brick. */
export const SHARED_USE_DAYS = 30;

export interface SharedBrickUse {
  id: string;
  name: string;
  /** This person's own replies in the last 30 days, by what paid for them. */
  replies: { allowance: number; lent: number; own: number };
}

/**
 * What a person used on each Brick a team shares (Khalid 23 Dec: each person sees their usage per shared Brick): the ones
 * they are in, and their own that someone else is in. Only their own replies, never what anyone else did there.
 */
export async function sharedBrickUse(personId: string, now: Date = new Date()): Promise<SharedBrickUse[]> {
  const [mine, held] = await Promise.all([
    sharedWithMe(personId),
    prisma.bot.findMany({
      where: { ownerId: personId, roomId: null, deletedAt: null, sharedAt: { not: null }, OR: [{ members: { some: { state: 'joined' } } }, { teams: { some: {} } }] },
      select: { id: true, name: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    }),
  ]);
  const bricks = [...held, ...mine.shared.map(({ id, name }) => ({ id, name }))];
  if (bricks.length === 0) return [];
  const rows = await prisma.botsAiUsage.groupBy({
    by: ['botId', 'keyOwnerId'],
    // A task's model rounds are each a row of their own, and are not replies
    where: { talkedPersonId: personId, botId: { in: bricks.map((brick) => brick.id) }, OR: [{ channel: null }, { channel: { not: 'task' } }], error: false, greeting: false, imageRead: false, timestamp: { gte: new Date(now.getTime() - SHARED_USE_DAYS * 86_400_000) } },
    _count: { _all: true },
  });
  return bricks.map(({ id, name }) => {
    const replies = { allowance: 0, lent: 0, own: 0 };
    for (const row of rows.filter((one) => one.botId === id)) replies[row.keyOwnerId === null ? 'allowance' : row.keyOwnerId === personId ? 'own' : 'lent'] += row._count._all;
    return { id, name, replies };
  });
}
