import * as Sentry from '@sentry/nextjs';
import { artifactFiles } from '@/lib/artifact-storage';
import { prisma } from '@/lib/db';
import { mayManage } from '@/lib/library';
import { inLibrary, pageHash, shutOut } from '@/lib/library-service';
import { ADMIN_KEY } from '@/lib/roles';

/**
 * The Universe team removes a Library copy, with a reason (super admins only). The copy stops opening for everyone; the
 * universe's owner and admins and the person who added it are told why, never who reported it. Only the Universe
 * team can put it back: the mark is separate from the universe's own removal, which its managers can undo. While it
 * stands, none of the removed pages can be added to that Library again, and each removal and its undoing is recorded.
 */
export const REASON_MAX = 500;
export const REMOVED_PAGE = 50;
const NOTICE = 'library-removed';

/** The fingerprints of a copy's pages. A page the bucket cannot give is counted and reported: the removal goes ahead. */
async function pagesOf(itemId: string, files: { get(key: string): Promise<string> }): Promise<{ hashes: string[]; unread: number }> {
  const versions = await prisma.libraryItemVersion.findMany({ where: { itemId }, select: { fileKey: true } });
  const hashes: string[] = [];
  let unread = 0;
  for (const version of versions) {
    try {
      hashes.push(pageHash(await files.get(version.fileKey)));
    } catch (error) {
      unread++;
      Sentry.captureException(error);
    }
  }
  return { hashes: [...new Set(hashes)], unread };
}

/** Null when the copy is gone or already removed. `unread`: pages with no fingerprint, which could be added again. */
export async function removeForUniverse(
  itemId: string,
  adminId: string,
  reason: string,
  { files = artifactFiles, now = new Date() }: { files?: { get(key: string): Promise<string> }; now?: Date } = {},
): Promise<{ unread: number } | null> {
  const { hashes: contentHashes, unread } = await pagesOf(itemId, files);
  const at = await prisma.libraryItem.findUnique({ where: { id: itemId }, select: { universeId: true } });
  if (!at) return null;
  // Under the Library's lock, as every write to it: a copy being added or brought back has either landed or will see this removal
  return inLibrary(at.universeId, async (tx) => {
    // Locked first: the mark and the withdrawal are written together, as the database asks
    const [copy] = await tx.$queryRaw<{ withdrawn: boolean }[]>`SELECT (withdrawn_at IS NOT NULL) AS withdrawn FROM library_items WHERE id = ${itemId} AND platform_removed_at IS NULL FOR UPDATE`;
    if (!copy) return null;
    await tx.libraryItem.update({
      where: { id: itemId },
      data: {
        platformRemovedAt: now,
        platformRemovedById: adminId,
        platformRemovedReason: reason,
        // When the universe had already removed it, that removal is kept as it was, and outlasts ours
        ...(copy.withdrawn ? {} : { withdrawnAt: now, withdrawnById: adminId }),
      },
    });
    await tx.libraryPass.deleteMany({ where: { itemId } });
    await tx.libraryPlatformReport.updateMany({ where: { itemId, closedAt: null }, data: { closedAt: now, closedBy: adminId } });

    const item = await tx.libraryItem.findUniqueOrThrow({
      where: { id: itemId },
      select: {
        title: true,
        universeId: true,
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
    await tx.libraryPlatformRemoval.create({ data: { itemId, universeId: item.universeId, title: item.title, reason, contentHashes, removedAt: now, removedById: adminId } });
    // Someone banned from the universe is not told as an admin of it. Who added the copy hears of their own work either way.
    const inside: string[] = [];
    for (const userId of new Set([item.universe.ownerId, ...admins])) if (!(await shutOut(item.universeId, userId, now, tx))) inside.push(userId);
    const told = [...new Set([...inside, ...(item.addedById ? [item.addedById] : [])])];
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
    return { unread };
  });
}

/** Undoes a removal by the Universe team. False when there is none to undo. */
export async function putBackForUniverse(itemId: string, adminId: string, now: Date = new Date()): Promise<boolean> {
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
    await tx.libraryPlatformRemoval.updateMany({ where: { itemId, putBackAt: null }, data: { putBackAt: now, putBackById: adminId } });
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
