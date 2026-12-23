import { NextRequest, NextResponse } from 'next/server';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { validateAdminToken } from '@/lib/auth';
import { getSessionUser, type SessionUser } from '@/lib/auth-session';
import { canManageThisBot } from '@/lib/bot-permissions';
import { isBrick, ownsBrick } from '@/lib/brick';
import { has } from '@/lib/permissions';
import { accessFor, allows } from '@/lib/role-access';
import { permissionsForWorld } from '@/lib/roles';
import { canSeeRoom, canSeeUniverse, canSeeWorld } from '@/lib/room-visibility';

/**
 * Who is making a request to the admin API.
 *
 * - `admin-token`: the caller presented the server's ADMIN_API_TOKEN.
 * - `user`: the caller has a valid session.
 */
export type Viewer =
  | { kind: 'admin-token' }
  | { kind: 'user'; user: SessionUser };

function hasAdminToken(request: NextRequest): boolean {
  try {
    return validateAdminToken(request);
  } catch {
    // ADMIN_API_TOKEN not configured: no request can present it.
    return false;
  }
}

/** Resolve the viewer for a request, or null when the caller is not signed in. */
export async function getViewer(request: NextRequest): Promise<Viewer | null> {
  if (hasAdminToken(request)) {
    return { kind: 'admin-token' };
  }
  const user = await getSessionUser(request);
  return user ? { kind: 'user', user } : null;
}

/** Admin-token callers and super admins may see and manage everything. */
export function isPrivileged(viewer: Viewer | null): boolean {
  if (!viewer) return false;
  return viewer.kind === 'admin-token' || viewer.user.isSuperAdmin === true;
}

/** The session user's id, or null for admin-token / anonymous callers. */
export function viewerUserId(viewer: Viewer | null): string | null {
  return viewer?.kind === 'user' ? viewer.user.id : null;
}

/**
 * A world's members are managed by the owner of its universe, or by a world member tagged `admin` (the same rule
 * the members routes apply).
 */
export async function canManageWorldMembers(userId: string, worldId: string): Promise<boolean> {
  const world = await prisma.world.findUnique({
    where: { id: worldId },
    select: { universe: { select: { ownerId: true } } },
  });
  if (!world) return false;
  if (world.universe.ownerId === userId) return true;

  const member = await prisma.worldMember.findFirst({
    where: { worldId, userId, tags: { has: 'admin' } },
  });
  return !!member;
}

/**
 * A bot is managed by whoever can manage the room it lives in, unless the bot's own Manage rules say otherwise (#427).
 * A Brick has no room: only its owner manages it (game #1992).
 */
export async function canManageBot(userId: string, botId: string): Promise<boolean> {
  const bot = await prisma.bot.findUnique({
    where: { id: botId },
    select: { id: true, createdById: true, roomId: true, ownerId: true, deletedAt: true },
  });
  return !!bot && (await canManageThisBot(userId, null, bot, { creatorPasses: false }));
}

export type AccessScope =
  | { universeId: string }
  | { worldId: string }
  | { roomId: string };

type ScopeUser = Pick<SessionUser, 'id' | 'isSuperAdmin'>;

/** Their roles in this world carry See visitors, and they may see the world at all. */
async function seesVisitorsIn(
  user: ScopeUser,
  world: { id: string; universeId: string; isPublic: boolean; universe: { isPublic: boolean; ownerId: string } },
): Promise<{ permitted: boolean; member: boolean }> {
  const member = await prisma.worldMember.findUnique({
    where: { userId_worldId: { userId: user.id, worldId: world.id } },
    select: { tags: true },
  });
  const permissions = await permissionsForWorld({
    userId: user.id,
    worldId: world.id,
    universeId: world.universeId,
    worldTags: member?.tags ?? [],
  });
  return { permitted: has(permissions, 'SEE_VISITORS'), member: !!member };
}

/**
 * Whether this person may see every room behind a list of visitors. A world's or universe's list names visits to all of
 * its rooms, private ones too, so it goes only to somebody who may see each of them. Universe roles make their holders
 * members of the worlds they work in (syncWorldMembers), so an Admin or Editor of every world always passes.
 */
async function seesEveryRoom(user: ScopeUser, where: Prisma.RoomWhereInput): Promise<boolean> {
  const rooms = await prisma.room.findMany({
    where,
    select: { isPublic: true, world: { select: { id: true, isPublic: true, universe: { select: { isPublic: true, ownerId: true } } } } },
  });
  const memberWorldIds = await memberWorldIdsOf(user.id, [...new Set(rooms.map((room) => room.world.id))]);
  return rooms.every((room) => canSeeRoom(room, user, memberWorldIds));
}

/**
 * Who may see who visited a place: the universe's owner, and anyone whose roles there have See visitors. A universe's
 * visitors come from every world, so the universe page asks for it in every world. Whoever holds it, only through
 * Everyone or otherwise, must also be able to see the place and every room whose visits the list would name.
 */
export async function canSeeVisitors(user: ScopeUser, scope: AccessScope): Promise<boolean> {
  const WORLD = { id: true, universeId: true, isPublic: true, universe: { select: { isPublic: true, ownerId: true } } } as const;
  if ('universeId' in scope) {
    const universe = await prisma.universe.findUnique({
      where: { id: scope.universeId },
      select: { ownerId: true, isPublic: true },
    });
    if (!universe) return false;
    if (universe.ownerId === user.id) return true;
    const access = await accessFor(prisma, scope.universeId, user);
    if (!access || !allows(access, 'SEE_VISITORS', { allWorlds: true })) return false;
    if (!canSeeUniverse(universe, user, access.inUniverse)) return false;
    return seesEveryRoom(user, { world: { universeId: scope.universeId } });
  }
  if ('worldId' in scope) {
    const world = await prisma.world.findUnique({ where: { id: scope.worldId }, select: WORLD });
    if (!world) return false;
    if (world.universe.ownerId === user.id) return true;
    const { permitted, member } = await seesVisitorsIn(user, world);
    if (!permitted || !canSeeWorld(world, user, new Set(member ? [world.id] : []))) return false;
    return seesEveryRoom(user, { worldId: scope.worldId });
  }
  const room = await prisma.room.findUnique({
    where: { id: scope.roomId },
    select: { isPublic: true, world: { select: WORLD } },
  });
  if (!room) return false;
  if (room.world.universe.ownerId === user.id) return true;
  const { permitted, member } = await seesVisitorsIn(user, room.world);
  return permitted && canSeeRoom(room, user, new Set(member ? [room.world.id] : []));
}

/**
 * Of the rooms `where` matches, the ids of those this viewer could not see, so no list of visits names them to them.
 */
export async function unseenRoomIds(viewer: Viewer, where: Prisma.RoomWhereInput): Promise<string[]> {
  if (viewer.kind === 'admin-token' || viewer.user.isSuperAdmin) return [];
  const rooms = await prisma.room.findMany({
    where,
    select: { id: true, isPublic: true, world: { select: { id: true, isPublic: true, universe: { select: { isPublic: true, ownerId: true } } } } },
  });
  if (rooms.length === 0) return [];
  const memberWorldIds = await memberWorldIdsOf(viewer.user.id, [...new Set(rooms.map((room) => room.world.id))]);
  return rooms.filter((room) => !canSeeRoom(room, viewer.user, memberWorldIds)).map((room) => room.id);
}

/**
 * How much per-visitor detail a viewer may see in room access records:
 * - `full`: everything, including email and IP address (privileged viewers).
 * - `manager`: who visited and how, without email or IP address.
 * - `minimal`: only when and where a visit happened.
 */
export type AccessDetail = 'full' | 'manager' | 'minimal';

export async function accessDetailFor(
  viewer: Viewer | null,
  scope: AccessScope | null,
): Promise<AccessDetail> {
  if (isPrivileged(viewer)) return 'full';
  if (viewer?.kind !== 'user' || !scope) return 'minimal';
  return (await canSeeVisitors(viewer.user, scope)) ? 'manager' : 'minimal';
}

/**
 * A viewer may always see who made their own visits, so a record that
 * belongs to the viewer is shown at least at `manager` detail.
 */
export function detailForRecord(
  viewer: Viewer | null,
  record: { userId?: string | null; userUuid?: string | null },
  detail: AccessDetail,
): AccessDetail {
  if (detail !== 'minimal' || viewer?.kind !== 'user') return detail;
  const own =
    (!!record.userId && record.userId === viewer.user.id) ||
    (!!record.userUuid && record.userUuid === viewer.user.uuid);
  return own ? 'manager' : detail;
}

const MANAGER_HIDDEN_FIELDS = ['userEmail', 'ipAddress'] as const;
const MINIMAL_FIELDS = ['id', 'accessedAt', 'world', 'room'] as const;

/**
 * Reduce a room access record to what the given detail level may see.
 * Fields are omitted rather than nulled so the response shape tells the
 * client what it is allowed to know.
 */
export function redactAccess<T extends Record<string, unknown>>(
  entry: T,
  detail: AccessDetail,
): Partial<T> {
  if (detail === 'full') return entry;
  if (detail === 'manager') {
    const copy: Record<string, unknown> = { ...entry };
    for (const field of MANAGER_HIDDEN_FIELDS) delete copy[field];
    return copy as Partial<T>;
  }
  const copy: Record<string, unknown> = {};
  for (const field of MINIMAL_FIELDS) {
    if (field in entry) copy[field] = entry[field];
  }
  return copy as Partial<T>;
}

export function unauthorizedResponse(headers?: HeadersInit) {
  return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers });
}

export function forbiddenResponse(headers?: HeadersInit) {
  return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers });
}

/**
 * Whether this bot is someone else's Brick to this viewer (game #1992). A Brick is its owner's: nobody else reads or
 * manages it by its id, a super admin included, so this is asked before any privileged pass. The admin token is the bot
 * server, not a person, and is never shut out here. Nobody is, for a room bot.
 */
export async function isSomeoneElsesBrick(viewer: Viewer, botId: string): Promise<boolean> {
  if (viewer.kind !== 'user') return false;
  const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { roomId: true, ownerId: true, deletedAt: true } });
  return !!bot && isBrick(bot) && !ownsBrick(bot, viewer.user.id);
}

/**
 * Who may read one bot's figures and clear its saved chats: privileged viewers and managers of the bot's room. For a
 * Brick that is its owner (and the bot server) and nobody else: a super admin who does not own it is held to the same
 * rule as everyone, the one canManageBot keeps.
 */
export async function viewerManagesBot(viewer: Viewer, botId: string): Promise<boolean> {
  if (isPrivileged(viewer) && !(await isSomeoneElsesBrick(viewer, botId))) return true;
  return viewer.kind === 'user' && (await canManageBot(viewer.user.id, botId));
}

/**
 * Guard for routes that read the counts of one bot's data (conversation figures, metrics). What people said and what
 * the bot remembers use botContentReadDenied. Returns an error response when the viewer may not read it, or
 * null when they may: privileged viewers and managers of the bot's room, and for a Brick its owner alone
 * (viewerManagesBot).
 * A bot that does not exist is reported as forbidden so the response does
 * not reveal whether it exists; so is someone else's Brick.
 */
export async function botReadDenied(
  request: NextRequest,
  botId: string,
  headers?: HeadersInit,
): Promise<NextResponse | null> {
  const viewer = await getViewer(request);
  if (!viewer) return unauthorizedResponse(headers);
  return (await viewerManagesBot(viewer, botId)) ? null : forbiddenResponse(headers);
}

/**
 * Guard for routes that return what people said to a bot or what the bot remembers about them (transcripts, memory,
 * emotions): super admins and the admin token only. Never someone else's Brick (game #1992), except for the admin token (the
 * bot server): a Brick's chats, memory and emotions are its owner's, a super admin included, the same rule viewerManagesBot
 * keeps for its figures. Managers of
 * the bot's room read counts through botReadDenied, never the words. Same answers as botReadDenied: 401 signed out,
 * 403 otherwise.
 */
export async function botContentReadDenied(
  request: NextRequest,
  botId: string,
  headers?: HeadersInit,
): Promise<NextResponse | null> {
  const viewer = await getViewer(request);
  if (!viewer) return unauthorizedResponse(headers);
  if (!isPrivileged(viewer)) return forbiddenResponse(headers);
  return (await isSomeoneElsesBrick(viewer, botId)) ? forbiddenResponse(headers) : null;
}

/** The worlds this person is a member of, optionally limited to the given worlds. */
export async function memberWorldIdsOf(userId: string, worldIds?: string[]): Promise<Set<string>> {
  if (worldIds && worldIds.length === 0) return new Set();
  const rows = await prisma.worldMember.findMany({
    where: { userId, ...(worldIds ? { worldId: { in: worldIds } } : {}) },
    select: { worldId: true },
  });
  return new Set(rows.map((row) => row.worldId));
}
