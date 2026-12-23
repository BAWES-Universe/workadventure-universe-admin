import { prisma } from '@/lib/db';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Where a public universe stands this week, by visits, among the public universes. Null for a private one and for one
 * nobody visited in the last 7 days. Counts only, never who visited.
 */
export async function rankThisWeek(universe: { id: string; isPublic?: boolean }): Promise<{ position: number; of: number } | null> {
  if (universe.isPublic === false) return null;
  const publicIds = (await prisma.universe.findMany({ where: { isPublic: true }, select: { id: true } })).map(({ id }) => id);
  if (!publicIds.includes(universe.id)) return null;
  const counts = await prisma.roomAccess.groupBy({
    by: ['universeId'],
    where: { universeId: { in: publicIds }, accessedAt: { gte: new Date(Date.now() - WEEK_MS) } },
    _count: { _all: true },
  });
  const mine = counts.find((row) => row.universeId === universe.id)?._count._all ?? 0;
  if (mine === 0) return null;
  // Ties share the better place.
  return { position: 1 + counts.filter((row) => row._count._all > mine).length, of: publicIds.length };
}
