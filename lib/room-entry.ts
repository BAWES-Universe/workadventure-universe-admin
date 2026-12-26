/**
 * "Who can enter" (#314): a private room may be open to chosen roles only. This works out, from the roles people hold,
 * which of those rooms they may enter; canSeeRoom (lib/room-visibility.ts) does the rest.
 *
 * A person's roles in a world are the tags on their membership there (syncWorldMembers). The room's saved ids are
 * matched to the roles that exist now, so a deleted role opens nothing, even when a new role takes over its key.
 * Admin, and any role with Administrator, gets past every room rule.
 */
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { flag, parsePermissions } from '@/lib/permissions';
import { accessFor } from '@/lib/role-access';
import { isRestricted } from '@/lib/room-visibility';
import { withoutBanned } from '@/lib/banned';
import { ADMIN_KEY, EDITOR_KEY, EVERYONE_KEY, MEMBER_KEY } from '@/lib/roles';
import { isSuperAdmin, superAdminEmails } from '@/lib/super-admin';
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
 * open if that role were taken away. A ban closes a world's rooms to them; `bansAside` asks what their roles alone open.
 */
export async function roomsOpenByRoleFor(
  userIds: string[],
  rooms: GatedRoom[],
  withoutRoleId?: string,
  { bansAside = false }: { bansAside?: boolean } = {},
): Promise<Map<string, Set<string>>> {
  const open = new Map(userIds.map((id) => [id, new Set<string>()]));
  const gated = rooms.filter(isRestricted);
  if (gated.length === 0 || open.size === 0) return open;

  const held = await prisma.worldMember.findMany({
    where: { userId: { in: [...open.keys()] }, worldId: { in: [...new Set(gated.map((room) => room.world.id))] } },
    select: { userId: true, worldId: true, tags: true, world: { select: { universeId: true } } },
  });
  const memberships = bansAside ? held : await withoutBanned(held);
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
export async function roomsOpenByRole(
  userId: string | null | undefined,
  rooms: GatedRoom[],
  options?: { bansAside?: boolean },
): Promise<Set<string>> {
  if (!userId) return new Set();
  return (await roomsOpenByRoleFor([userId], rooms, undefined, options)).get(userId) ?? new Set();
}

/** What makes a room one open to chosen roles only, as a database filter (isRestricted says the same of a row). */
export const RESTRICTED_ROOMS = { isPublic: false, enterRoleIds: { isEmpty: false } } satisfies Prisma.RoomWhereInput;

/**
 * Of the rooms `where` matches, the ids of those open to chosen roles only that this person may neither enter nor edit.
 * For the lists and lookups that otherwise name any room: these they leave out. Nobody signed in may enter none of
 * them; a super admin may enter all. `editorsPass: false` asks what the door refuses them, editor or not.
 */
export async function lockedRooms(
  viewer: { id: string; isSuperAdmin?: boolean } | null,
  where: Prisma.RoomWhereInput,
  options?: { editorsPass?: boolean; bansAside?: boolean },
): Promise<Set<string>> {
  return new Set((await lockedRows(viewer, where, options)).map((room) => room.id));
}

/** A room that is not public: the room, its world or its universe is private. */
export const NOT_PUBLIC_ROOMS = {
  OR: [{ isPublic: false }, { world: { isPublic: false } }, { world: { universe: { isPublic: false } } }],
} satisfies Prisma.RoomWhereInput;

/**
 * Of the rooms `where` matches, the ids of those this person may not see at all, for lookups that name a room, or count
 * its visits, to whoever holds an id: lockedRooms, and every other room that is not public unless they own the
 * universe or are a member of the world with no ban from it. A super admin sees all.
 */
export async function unseenRooms(
  viewer: { id: string; isSuperAdmin?: boolean } | null,
  where: Prisma.RoomWhereInput,
  options?: { editorsPass?: boolean },
): Promise<Set<string>> {
  if (viewer?.isSuperAdmin) return new Set();
  const [unseen, closed] = await Promise.all([
    lockedRooms(viewer, where, options),
    prisma.room.findMany({
      where: { AND: [where, NOT_PUBLIC_ROOMS] },
      select: { id: true, world: { select: { id: true, universe: { select: { ownerId: true } } } } },
    }),
  ]);
  const others = closed.filter((room) => !unseen.has(room.id) && (!viewer || room.world.universe.ownerId !== viewer.id));
  if (!viewer) {
    for (const room of others) unseen.add(room.id);
    return unseen;
  }
  if (others.length === 0) return unseen;
  const memberships = await prisma.worldMember.findMany({
    where: { userId: viewer.id, worldId: { in: [...new Set(others.map((room) => room.world.id))] } },
    select: { worldId: true, world: { select: { universeId: true } } },
  });
  const mine = new Set((await withoutBanned(memberships.map((row) => ({ ...row, userId: viewer.id })))).map((row) => row.worldId));
  for (const room of others) if (!mine.has(room.world.id)) unseen.add(room.id);
  return unseen;
}

/** As unseenRooms, where only the account's id is known: whether it is a super admin is looked up when it matters. */
export async function unseenRoomsOfAccount(
  userId: string,
  where: Prisma.RoomWhereInput,
  options?: { editorsPass?: boolean },
): Promise<Set<string>> {
  return unlessSuperAdmin(userId, await unseenRooms({ id: userId }, where, options));
}

/**
 * How many of each world's (or universe's) rooms are kept from this person, to take off the room count shown beside it:
 * a count must not tell of a room the list beside it leaves out.
 */
export async function lockedRoomCounts(
  viewer: { id: string; isSuperAdmin?: boolean },
  place: { worlds: string[] } | { universes: string[] },
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const ids = 'worlds' in place ? place.worlds : place.universes;
  if (ids.length === 0) return counts;
  const rows = await lockedRows(viewer, 'worlds' in place ? { worldId: { in: ids } } : { world: { universeId: { in: ids } } });
  for (const { world } of rows) {
    const key = 'worlds' in place ? world.id : world.universeId;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

async function lockedRows(
  viewer: { id: string; isSuperAdmin?: boolean } | null,
  where: Prisma.RoomWhereInput,
  { editorsPass = true, bansAside = false }: { editorsPass?: boolean; bansAside?: boolean } = {},
) {
  if (viewer?.isSuperAdmin) return [];
  const rooms = await prisma.room.findMany({
    where: { AND: [where, RESTRICTED_ROOMS] },
    select: { id: true, isPublic: true, enterRoleIds: true, world: { select: { id: true, universeId: true, universe: { select: { ownerId: true } } } } },
  });
  if (rooms.length === 0 || !viewer) return rooms;
  const others = rooms.filter((room) => room.world.universe.ownerId !== viewer.id);
  if (others.length === 0) return [];
  const [open, edited] = await Promise.all([
    roomsOpenByRole(viewer.id, others, { bansAside }),
    editorsPass
      ? prisma.worldMember
          .findMany({
            where: { userId: viewer.id, worldId: { in: [...new Set(others.map((room) => room.world.id))] }, tags: { hasSome: [ADMIN_KEY, EDITOR_KEY] } },
            select: { worldId: true, world: { select: { universeId: true } } },
          })
          .then((rows) => withoutBanned(rows.map((row) => ({ ...row, userId: viewer.id }))))
      : [],
  ]);
  const edits = new Set(edited.map((membership) => membership.worldId));
  return others.filter((room) => !open.has(room.id) && !edits.has(room.world.id));
}

/**
 * Whether the room's door refuses this account, where only the id is known: what somebody may not enter, they may not
 * act inside either, by placing, keeping or running a Brick there. No exception for room editors, unlike the lists:
 * they may change the room, but go in only with one of its roles. `bansAside` asks what their roles alone say.
 */
export async function isLockedOut(userId: string, roomId: string, options: { bansAside?: boolean } = {}): Promise<boolean> {
  return (await lockedRoomsOfAccount(userId, { id: roomId }, { editorsPass: false, ...options })).size > 0;
}

/** As lockedRooms, where only the account's id is known: whether it is a super admin is looked up when it matters. */
export async function lockedRoomsOfAccount(
  userId: string,
  where: Prisma.RoomWhereInput,
  options?: { editorsPass?: boolean; bansAside?: boolean },
): Promise<Set<string>> {
  return unlessSuperAdmin(userId, await lockedRooms({ id: userId }, where, options));
}

/** These rooms, or none of them for a super admin's account. */
async function unlessSuperAdmin(userId: string, rooms: Set<string>): Promise<Set<string>> {
  if (rooms.size === 0) return rooms;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  return isSuperAdmin(user?.email ?? null) ? new Set() : rooms;
}

/**
 * The keys of the roles that open a restricted room, joined by commas, followed by the accounts the door lets in
 * without one (the universe's owner and super admins); empty for a room that is not restricted. The game asks about,
 * and may name the room to, only the people in the world list who hold one of these. None of it reaches a browser.
 */
export async function openToKeys(room: {
  isPublic: boolean;
  enterRoleIds?: string[] | null;
  world: { universeId: string };
}): Promise<string> {
  if (!isRestricted(room)) return '';
  const [roles, universe] = await Promise.all([
    prisma.role.findMany({
      where: { universeId: room.world.universeId },
      select: { id: true, key: true, permissions: true },
    }),
    prisma.universe.findUnique({ where: { id: room.world.universeId }, select: { ownerId: true } }),
  ]);
  const opens = roles.filter(
    (role) =>
      room.enterRoleIds?.includes(role.id) ||
      ((parsePermissions(role.permissions) ?? BigInt(0)) & flag('ADMINISTRATOR')) !== BigInt(0),
  );
  const emails = superAdminEmails();
  const accounts = await prisma.user.findMany({
    where: {
      OR: [
        { id: universe?.ownerId ?? '' },
        ...(emails.length > 0 ? [{ email: { in: emails, mode: 'insensitive' as const } }] : []),
      ],
    },
    select: { uuid: true },
  });
  return [...new Set([ADMIN_KEY, ...opens.map((role) => role.key), ...accounts.map((account) => account.uuid)])].join(',');
}

/**
 * What the game is told about who may be named a room. `roomPrivate`: the room, its world or its universe is private.
 * `openTo`: the roles that open it, or "*" for a room that is private by itself in a public world and universe, where
 * visitors stand beside members and no role says which is which.
 */
export async function roomRuleOf(room: {
  isPublic: boolean;
  enterRoleIds?: string[] | null;
  world: { universeId: string; isPublic: boolean; universe: { isPublic: boolean } };
}): Promise<{ openTo: string; roomPrivate: boolean }> {
  const around = room.world.isPublic && room.world.universe.isPublic;
  const openTo = (await openToKeys(room)) || (!room.isPublic && around ? '*' : '');
  return { openTo, roomPrivate: !room.isPublic || !around };
}

/** Whether their tags there let them edit the world's rooms: the same check the room's own save makes. */
export async function editsRoomsIn(userId: string, worldId: string): Promise<boolean> {
  const membership = await prisma.worldMember.findFirst({
    where: { worldId, userId, tags: { hasSome: [ADMIN_KEY, EDITOR_KEY] } },
    select: { world: { select: { universeId: true } } },
  });
  return !!membership && (await withoutBanned([{ ...membership, userId, worldId }])).length > 0;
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
 * What to save for "Who can enter", or null when a chosen role is not one this person can choose. Choosing Member means
 * every member, saved as empty. Roles this person cannot see stay on the list when they change the rest, also when they
 * untick the last one they can see.
 */
export function nextEnterRoleIds(
  chosen: readonly string[],
  current: readonly string[],
  offered: { roles: EntryRole[]; hidden: Set<string> },
): string[] | null {
  const byId = new Map(offered.roles.map((role) => [role.id, role]));
  if (!chosen.every((id) => byId.has(id))) return null;
  if (chosen.some((id) => byId.get(id)?.key === MEMBER_KEY)) return [];
  return [...new Set([...chosen, ...current.filter((id) => offered.hidden.has(id))])];
}
