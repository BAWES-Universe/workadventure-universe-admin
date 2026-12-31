import { prisma } from '@/lib/db';

/**
 * Reports of Library copies as Universe sees them (super admins only). A universe's admins never see this list or who reported,
 * and nothing they do to the copy or to their own reports removes a row from it.
 */
export const PAGE = 50;

/**
 * One time a report was sent. A report sent again after it was closed keeps its number and takes a new time, so the two together
 * say which time is meant.
 */
export type Occurrence = { number: number; createdAt: Date };

/** The open reports, the latest sent first. `before`: the last one of the page above. */
export async function openPlatformReports(before?: Occurrence) {
  const rows = await prisma.libraryPlatformReport.findMany({
    where: {
      closedAt: null,
      ...(before ? { OR: [{ createdAt: { lt: before.createdAt } }, { createdAt: before.createdAt, number: { lt: before.number } }] } : {}),
    },
    orderBy: [{ createdAt: 'desc' }, { number: 'desc' }],
    take: PAGE + 1,
  });
  const shown = rows.slice(0, PAGE);
  const [universes, items] = await Promise.all([
    prisma.universe.findMany({ where: { id: { in: shown.map((row) => row.universeId) } }, select: { id: true, name: true } }),
    prisma.libraryItem.findMany({ where: { id: { in: shown.map((row) => row.itemId) } }, select: { id: true, title: true, addedByName: true, withdrawnAt: true, platformRemovedAt: true } }),
  ]);
  return {
    reports: shown.map((row) => {
      const item = items.find((one) => one.id === row.itemId);
      return {
        number: row.number,
        itemId: row.itemId,
        // As it was reported; the newer title beside it when it changed since
        title: row.title,
        nowTitle: item && item.title !== row.title ? item.title : null,
        universe: universes.find((one) => one.id === row.universeId)?.name ?? null,
        addedBy: item?.addedByName ?? null,
        copy: !item ? ('deleted' as const) : item.platformRemovedAt ? ('universe' as const) : item.withdrawnAt ? ('removed' as const) : ('there' as const),
        reporterId: row.reporterId,
        createdAt: row.createdAt,
      };
    }),
    next: rows.length > PAGE ? { number: shown[shown.length - 1].number, createdAt: shown[shown.length - 1].createdAt } : null,
  };
}

/** Looked at. Only the time that was looked at is closed: false when it is not open, or was sent again since. */
export async function closePlatformReport({ number, createdAt }: Occurrence, adminId: string, now: Date = new Date()): Promise<boolean> {
  const { count } = await prisma.libraryPlatformReport.updateMany({ where: { number, createdAt, closedAt: null }, data: { closedAt: now, closedBy: adminId } });
  return count === 1;
}
