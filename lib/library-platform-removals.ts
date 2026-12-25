import { prisma } from '@/lib/db';
import { mayManage } from '@/lib/library';
import { ADMIN_KEY } from '@/lib/roles';

/**
 * The Universe team removes a Library copy, with a reason (super admins only). The copy stops opening for everyone; the
 * universe's owner and admins and the person who added it are told why, never who reported it. Only the Universe
 * team can put it back: the mark is separate from the universe's own removal, which its managers can undo.
 */
export const REASON_MAX = 500;
export const REMOVED_PAGE = 50;
const NOTICE = 'library-removed';

export async function removeForUniverse(itemId: string, adminId: string, reason: string, now: Date = new Date()): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.libraryItem.updateMany({
      where: { id: itemId, platformRemovedAt: null },
      data: { platformRemovedAt: now, platformRemovedById: adminId, platformRemovedReason: reason },
    });
    if (!count) return false;
    // When the universe had already removed it, that removal is kept as it was, and outlasts ours
    await tx.libraryItem.updateMany({ where: { id: itemId, withdrawnAt: null }, data: { withdrawnAt: now, withdrawnById: adminId } });
    await tx.libraryPass.deleteMany({ where: { itemId } });
    await tx.libraryPlatformReport.updateMany({ where: { itemId, closedAt: null }, data: { closedAt: now, closedBy: adminId } });

    const item = await tx.libraryItem.findUniqueOrThrow({
      where: { id: itemId },
      select: {
        title: true,
        addedById: true,
        universe: {
          select: {
            name: true,
            ownerId: true,
            members: {
              where: { user: { isGuest: false }, roles: { some: {} } },
              select: { userId: true, roles: { select: { allWorlds: true, role: { select: { key: true, permissions: true } } } } },
            },
          },
        },
      },
    });
    // Its admins: Administrators, and whoever holds the Admin role in every world
    const admins = item.universe.members
      .filter((member) => member.roles.some((row) => row.allWorlds && row.role.key === ADMIN_KEY) || mayManage(false, member.roles.map((row) => ({ ...row.role, allWorlds: row.allWorlds }))))
      .map((member) => member.userId);
    const told = [...new Set([item.universe.ownerId, ...admins, ...(item.addedById ? [item.addedById] : [])])];
    await tx.userNotice.createMany({
      data: told.map((userId) => ({
        userId,
        kind: NOTICE,
        dedupeKey: `${NOTICE}:${itemId}:${now.getTime()}`,
        title: `Universe removed “${item.title}”`.slice(0, 200),
        body: `It was in the ${item.universe.name} Library. Reason: ${reason}`.slice(0, 1000),
      })),
      skipDuplicates: true,
    });
    return true;
  });
}

/** Undoes a removal by the Universe team. False when there is none to undo. */
export async function putBackForUniverse(itemId: string, now: Date = new Date()): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const item = await tx.libraryItem.findUnique({ where: { id: itemId }, select: { withdrawnAt: true, platformRemovedAt: true } });
    if (!item?.platformRemovedAt) return false;
    // Ours when it was made by the removal itself; an earlier one is the universe's own and stays
    const ours = item.withdrawnAt?.getTime() === item.platformRemovedAt.getTime();
    const { count } = await tx.libraryItem.updateMany({
      where: { id: itemId, platformRemovedAt: item.platformRemovedAt },
      data: { platformRemovedAt: null, platformRemovedById: null, platformRemovedReason: null, ...(ours ? { withdrawnAt: null, withdrawnById: null } : {}) },
    });
    if (!count) return false;
    // The notices no longer say what is so
    await tx.userNotice.updateMany({ where: { kind: NOTICE, dedupeKey: { startsWith: `${NOTICE}:${itemId}:` }, dismissedAt: null }, data: { dismissedAt: now } });
    return true;
  });
}

/** The copies Universe has removed, newest first. */
export async function removedByUniverse(skip = 0) {
  const rows = await prisma.libraryItem.findMany({
    where: { platformRemovedAt: { not: null } },
    orderBy: [{ platformRemovedAt: 'desc' }, { id: 'asc' }],
    skip,
    take: REMOVED_PAGE + 1,
    select: { id: true, title: true, addedByName: true, platformRemovedAt: true, platformRemovedReason: true, universe: { select: { name: true } } },
  });
  return {
    removed: rows.slice(0, REMOVED_PAGE).map((row) => ({
      itemId: row.id,
      title: row.title,
      universe: row.universe.name,
      addedBy: row.addedByName,
      reason: row.platformRemovedReason ?? '',
      removedAt: row.platformRemovedAt as Date,
    })),
    removedNext: rows.length > REMOVED_PAGE ? skip + REMOVED_PAGE : null,
  };
}
