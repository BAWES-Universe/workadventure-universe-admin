/**
 * "Who can enter" (#314): a private room may be open to chosen roles only. This works out, from the roles people hold,
 * which of those rooms they may enter; canSeeRoom (lib/room-visibility.ts) does the rest.
 *
 * A person's roles in a world are the tags on their membership there (syncWorldMembers). The room's saved ids are
 * matched to the roles that exist now, so a deleted role opens nothing, even when a new role takes over its key.
 * Admin, and any role with Administrator, gets past every room rule.
 */
import { prisma } from '@/lib/db';
import { flag, parsePermissions } from '@/lib/permissions';
import { accessFor } from '@/lib/role-access';
import { isRestricted } from '@/lib/room-visibility';
import { ADMIN_KEY, EDITOR_KEY, EVERYONE_KEY, MEMBER_KEY } from '@/lib/roles';
import { seesHiddenRoles } from '@/lib/universe-route';

export interface GatedRoom {
  id: string;
  isPublic: boolean;
  enterRoleIds?: string[] | null;
  world: { id: string };
}

/**
 * For many people at once: the ids of the restricted rooms each one's roles open. No queries when no room is
 * restricted, so places that use no such rule cost what they did before. `withoutRoleId` asks what they would still
 * open if that role were taken away.
 */
export async function roomsOpenByRoleFor(
  userIds: string[],
  rooms: GatedRoom[],
  withoutRoleId?: string,
): Promise<Map<string, Set<string>>> {
  const open = new Map(userIds.map((id) => [id, new Set<string>()]));
  const gated = rooms.filter(isRestricted);
  if (gated.length === 0 || open.size === 0) return open;

  const memberships = await prisma.worldMember.findMany({
    where: { userId: { in: [...open.keys()] }, worldId: { in: [...new Set(gated.map((room) => room.world.id))] } },
    select: { userId: true, worldId: true, tags: true, world: { select: { universeId: true } } },
  });
  if (memberships.length === 0) return open;
  const roles = await prisma.role.findMany({
    where: { universeId: { in: [...new Set(memberships.map((membership) => membership.world.universeId))] } },
    select: { id: true, universeId: true, key: true, permissions: true },
  });

  for (const membership of memberships) {
    const taken = roles.find((role) => role.id === withoutRoleId && role.universeId === membership.world.universeId);
    const tags = membership.tags.filter((tag) => tag !== taken?.key);
    const mine = roles.filter((role) => role.universeId === membership.world.universeId && tags.includes(role.key));
    const passesAll =
      tags.includes(ADMIN_KEY) ||
      mine.some((role) => ((parsePermissions(role.permissions) ?? BigInt(0)) & flag('ADMINISTRATOR')) !== BigInt(0));
    for (const room of gated) {
      if (room.world.id !== membership.worldId) continue;
      if (passesAll || mine.some((role) => room.enterRoleIds?.includes(role.id))) open.get(membership.userId)?.add(room.id);
    }
  }
  return open;
}

/** The ids of the restricted rooms this person's roles open. Nobody signed in opens none. */
export async function roomsOpenByRole(userId: string | null | undefined, rooms: GatedRoom[]): Promise<Set<string>> {
  if (!userId) return new Set();
  return (await roomsOpenByRoleFor([userId], rooms)).get(userId) ?? new Set();
}

/** Whether their tags there let them edit the world's rooms: the same check the room's own save makes. */
export async function editsRoomsIn(userId: string, worldId: string): Promise<boolean> {
  return !!(await prisma.worldMember.findFirst({
    where: { worldId, userId, tags: { hasSome: [ADMIN_KEY, EDITOR_KEY] } },
    select: { id: true },
  }));
}

/** A role as "Who can enter" offers it. */
export interface EntryRole {
  id: string;
  key: string;
  name: string;
  color: string;
}

/**
 * The roles "Who can enter" offers this person, highest first: every role but Everyone (a private room is never open to
 * everyone). A role whose badge is off is offered only to people who manage or give roles; `hidden` holds the ids of the
 * ones kept from them.
 */
export async function entryRoles(
  universeId: string,
  user: { id: string; isSuperAdmin?: boolean } | null,
): Promise<{ roles: EntryRole[]; hidden: Set<string> }> {
  const [rows, access] = await Promise.all([
    prisma.role.findMany({
      where: { universeId, key: { not: EVERYONE_KEY } },
      select: { id: true, key: true, name: true, color: true, showBadge: true, position: true },
    }),
    user ? accessFor(prisma, universeId, user) : Promise.resolve(null),
  ]);
  const seesAll = !!user?.isSuperAdmin || (!!access && seesHiddenRoles(access));
  const offered = (role: (typeof rows)[number]) => seesAll || role.showBadge || role.key === MEMBER_KEY;
  return {
    roles: rows
      .filter(offered)
      .sort((a, b) => b.position - a.position || a.key.localeCompare(b.key))
      .map(({ id, key, name, color }) => ({ id, key, name, color })),
    hidden: new Set(rows.filter((role) => !offered(role)).map((role) => role.id)),
  };
}

/**
 * What to save for "Who can enter", or null when a chosen role is not one this person can choose. Choosing Member (or
 * nothing) means every member, saved as empty. Roles this person cannot see stay on the list when they change the rest.
 */
export function nextEnterRoleIds(
  chosen: readonly string[],
  current: readonly string[],
  offered: { roles: EntryRole[]; hidden: Set<string> },
): string[] | null {
  const byId = new Map(offered.roles.map((role) => [role.id, role]));
  if (!chosen.every((id) => byId.has(id))) return null;
  if (chosen.length === 0 || chosen.some((id) => byId.get(id)?.key === MEMBER_KEY)) return [];
  return [...new Set([...chosen, ...current.filter((id) => offered.hidden.has(id))])];
}
