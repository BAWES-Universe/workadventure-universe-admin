import type { Prisma } from '@prisma/client';
import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { validateAdminToken } from '@/lib/auth';
import { getSessionUser, type SessionUser } from '@/lib/auth-session';
import { canManageThisBot } from '@/lib/bot-permissions';
import { isBrick, ownsBrick } from '@/lib/brick';
import { canSeeRoom, isRestricted } from '@/lib/room-visibility';
import { lockedRooms, roomsOpenByRole } from '@/lib/room-entry';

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

/** A universe is managed by its owner. */
export async function canManageUniverse(userId: string, universeId: string): Promise<boolean> {
  const universe = await prisma.universe.findUnique({
    where: { id: universeId },
    select: { ownerId: true },
  });
  return !!universe && universe.ownerId === userId;
}

/**
 * A world is managed by the owner of its universe, or by a world member
 * tagged `admin` or `editor`.
 */
export async function canManageWorld(userId: string, worldId: string): Promise<boolean> {
  const world = await prisma.world.findUnique({
    where: { id: worldId },
    select: { universe: { select: { ownerId: true } } },
  });
  if (!world) return false;
  if (world.universe.ownerId === userId) return true;

  const member = await prisma.worldMember.findFirst({
    where: {
      worldId,
      userId,
      tags: { hasSome: ['admin', 'editor'] },
    },
  });
  return !!member;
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
 * A room is managed by the owner of its universe, or by a world member tagged `admin` or `editor`. This is not the
 * Manage bots permission: who sees visitor details does not change with it.
 */
export async function canManageRoom(userId: string, roomId: string): Promise<boolean> {
  const room = await prisma.room.findUnique({
    where: { id: roomId },
    select: { worldId: true, world: { select: { universe: { select: { ownerId: true } } } } },
  });
  if (!room) return false;
  if (room.world.universe.ownerId === userId) return true;

  const member = await prisma.worldMember.findFirst({
    where: { worldId: room.worldId, userId, tags: { hasSome: ['admin', 'editor'] } },
    select: { id: true },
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

/**
 * Of the rooms `where` matches, the ids of those this viewer could not see, so no list of visits names them to them.
 */
export async function unseenRoomIds(viewer: Viewer, where: Prisma.RoomWhereInput): Promise<string[]> {
  if (viewer.kind === 'admin-token' || viewer.user.isSuperAdmin) return [];
  const rooms = await prisma.room.findMany({
    where,
    select: { id: true, isPublic: true, enterRoleIds: true, world: { select: { id: true, isPublic: true, universe: { select: { isPublic: true, ownerId: true } } } } },
  });
  if (rooms.length === 0) return [];
  const [memberWorldIds, openByRole] = await Promise.all([
    memberWorldIdsOf(viewer.user.id, [...new Set(rooms.map((room) => room.world.id))]),
    roomsOpenByRole(viewer.user.id, rooms),
  ]);
  const unseen = rooms.filter((room) => !canSeeRoom(room, viewer.user, memberWorldIds, openByRole));
  // A room open to chosen roles only is still run by the people who edit the world's rooms
  const gated = unseen.filter(isRestricted).map((room) => room.id);
  const locked = gated.length > 0 ? await lockedRooms(viewer.user, { id: { in: gated } }) : new Set<string>();
  return unseen.filter((room) => !isRestricted(room) || locked.has(room.id)).map((room) => room.id);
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
  const userId = viewerUserId(viewer);
  if (!userId || !scope) return 'minimal';

  let manages = false;
  if ('universeId' in scope) {
    manages = await canManageUniverse(userId, scope.universeId);
  } else if ('worldId' in scope) {
    manages = await canManageWorld(userId, scope.worldId);
  } else {
    manages = await canManageRoom(userId, scope.roomId);
  }
  return manages ? 'manager' : 'minimal';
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
