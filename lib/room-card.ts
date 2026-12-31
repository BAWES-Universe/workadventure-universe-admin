import { prisma } from '@/lib/db';
import type { SessionUser } from '@/lib/auth-session';
import { memberWorldIdsOf } from '@/lib/access-scope';
import { bansCoveringWorld } from '@/lib/moderation';
import { roomsOpenByRole } from '@/lib/room-entry';
import { canSeeRoom } from '@/lib/room-visibility';
import { validWamSegment } from '@/lib/map-storage';
import { configuredPlayUrl, roomWamAddresses } from '@/lib/room-wam';
import { parsePlayUri } from '@/lib/utils';

/** What the game draws on the card of a room link sent in chat: only for somebody who may enter the room. */
export interface RoomCard {
  room: { id: string; name: string };
  world: { name: string };
  universe: { name: string };
  /** The preview picture of the template the room was made from. A room with its own map link has none. */
  pictureUrl: string | null;
  /**
   * The file the room opens: its saved room file, or its plain map while it has never been opened. The game draws the
   * card's picture from it when there is no preview. Only read here: asking for a card never makes or moves a file.
   */
  mapUrl: string | null;
}

/** A room's path is its three slugs; nothing longer is read or looked up. */
const PATH_MAX = 1024;

/**
 * How often one address may ask. A card asks when it is drawn and once a minute while it stays on screen, so this is
 * far above what people behind one office address send. Counted per server process.
 */
export const ASKS_A_MINUTE = 300;
const ADDRESSES_KEPT = 10_000;
const asks = new Map<string, { since: number; count: number }>();

/** Whether this address may ask again now. */
export function allowRoomCardAsk(address: string, now = Date.now()): boolean {
  let window = asks.get(address);
  if (!window || now - window.since >= 60_000) {
    window = { since: now, count: 0 };
    // Moved to the end, so that the one dropped below is the one whose minute began longest ago
    asks.delete(address);
    asks.set(address, window);
    const oldest = asks.keys().next().value;
    if (asks.size > ADDRESSES_KEPT && oldest !== undefined) asks.delete(oldest);
  }
  window.count += 1;
  return window.count <= ASKS_A_MINUTE;
}

/** The slugs of a room's path, `/@/universe/world/room`, or null when it is not one. */
export function parseRoomPath(path: string | null): { universe: string; world: string; room: string } | null {
  if (!path || path.length > PATH_MAX || !path.startsWith('/@/')) return null;
  try {
    const url = new URL(path, 'http://play.invalid');
    if (url.pathname.split('/').filter(Boolean).length !== 4) return null;
    const { universe, world, room } = parsePlayUri(url.toString());
    return { universe, world, room };
  } catch {
    return null;
  }
}

/**
 * The address of a room's saved file, on the storage set now as when the room is opened: the stored one can name the
 * storage of before. Undefined for a room that has none yet, or that opens its plain map.
 */
function savedFile(slugs: { universe: string; world: string; room: string }, stored: string | null): string | undefined {
  const storage = process.env.PUBLIC_MAP_STORAGE_URL;
  const play = configuredPlayUrl();
  const { universe, world, room } = slugs;
  if (!stored || !storage || !play || ![universe, world, room].every(validWamSegment)) return undefined;
  return roomWamAddresses(storage, new URL(play).hostname, universe, world, room, stored)[0].url;
}

/**
 * The room at these slugs as `viewer` (null for a guest) may see it, or null when there is no such room or they may not
 * enter it: the two are not told apart, so a card never says that a private room exists. "May enter" is the game's own
 * rule, canSeeRoom and no ban covering the world, on their account or their address.
 */
export async function findRoomCard(
  slugs: { universe: string; world: string; room: string },
  viewer: Pick<SessionUser, 'id' | 'isSuperAdmin'> | null,
  ipAddress: string | null,
): Promise<RoomCard | null> {
  const room = await prisma.room.findFirst({
    where: { slug: slugs.room, world: { slug: slugs.world, universe: { slug: slugs.universe } } },
    select: {
      id: true,
      name: true,
      isPublic: true,
      enterRoleIds: true,
      mapUrl: true,
      wamUrl: true,
      templateMap: { select: { previewImageUrl: true, mapUrl: true } },
      world: {
        select: {
          id: true,
          name: true,
          isPublic: true,
          universeId: true,
          universe: { select: { name: true, isPublic: true, ownerId: true } },
        },
      },
    },
  });
  if (!room) return null;

  const memberWorldIds = viewer ? await memberWorldIdsOf(viewer.id, [room.world.id]) : new Set<string>();
  if (!canSeeRoom(room, viewer, memberWorldIds, await roomsOpenByRole(viewer?.id, [room]))) return null;

  const who = [...(viewer ? [{ userId: viewer.id }] : []), ...(ipAddress ? [{ ipAddress }] : [])];
  if (who.length) {
    const ban = await prisma.ban.findFirst({
      where: { AND: [bansCoveringWorld(room.world), { OR: who }] },
      select: { id: true },
    });
    if (ban) return null;
  }

  const template = room.templateMap;
  return {
    room: { id: room.id, name: room.name },
    world: { name: room.world.name },
    universe: { name: room.world.universe.name },
    // A room moved to its own map link keeps its template's id: that template's preview is no longer a picture of it
    pictureUrl: template?.previewImageUrl && (!room.mapUrl || room.mapUrl === template.mapUrl) ? template.previewImageUrl : null,
    mapUrl: savedFile(slugs, room.wamUrl) || room.mapUrl || template?.mapUrl || null,
  };
}
