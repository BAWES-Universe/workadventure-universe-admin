import { prisma } from '@/lib/db';
import { findUserByIdentifier } from '@/lib/user-identifier';
import { canSeeRoom } from '@/lib/room-visibility';
import { memberWorldIdsOf } from '@/lib/access-scope';
import { bansCoveringWorld } from '@/lib/moderation';
import { isSuperAdmin } from '@/lib/super-admin';
import { hiddenSystemOwnerId } from '@/lib/system-user';
import { buildPlayUri, parsePlayUri } from '@/lib/utils';

/** A room a Brick may show to the person it is talking to. */
export interface Place {
  roomUrl: string;
  room: string;
  world: string;
  universe: string;
  description?: string;
  /** The preview picture of the template the room was made from. A room with its own map link has none. */
  pictureUrl?: string;
}

export const MAX_PLACES = 5;

function playBaseUrl(): string {
  return process.env.PLAY_URL || process.env.NEXT_PUBLIC_PLAY_URL || 'http://play.workadventure.localhost';
}

/** The slugs a room address points at, or null when it is not a room address. */
function slugsOf(roomUrl: string | null | undefined): { universe: string; world: string; room: string } | null {
  if (!roomUrl) return null;
  try {
    return parsePlayUri(roomUrl);
  } catch {
    return null;
  }
}

/**
 * The rooms `userId` may enter that match, best first; null when there is no such Brick.
 *
 * "May enter" is the game's own rule: canSeeRoom (public, or theirs, or a world they belong to) and no ban covering
 * the world. Who somebody is counts only once they have signed in: `userId` is whatever the game was sent, and a
 * member's id is not a secret. So without `signedIn`, as for a guest or an unknown person, only public rooms are
 * given; a ban on the account found still counts. Looked in: the universe of the Brick's room (or of
 * where it walks or lives), and the universes the person owns or belongs to a world of. Never every universe there is.
 *
 * `roomUrl` asks about that one room; otherwise every word of `query` must be in the room's, world's or universe's
 * name or the room's description.
 */
export async function findPlaces(
  botId: string,
  userId: string,
  ask: { query?: string; roomUrl?: string; signedIn?: boolean },
): Promise<Place[] | null> {
  const bot = await prisma.bot.findUnique({
    where: { id: botId },
    select: { room: { select: { world: { select: { id: true, universeId: true } } } } },
  });
  if (!bot) return null;

  const user = await findUserByIdentifier(userId);
  const account = ask.signedIn && user && !user.isGuest ? user : null;
  const viewer = account ? { id: account.id, isSuperAdmin: isSuperAdmin(account.email) } : null;
  const memberWorldIds = viewer ? await memberWorldIdsOf(viewer.id) : new Set<string>();

  const one = ask.roomUrl === undefined ? undefined : slugsOf(ask.roomUrl);
  if (ask.roomUrl !== undefined && !one) return [];

  const botWorld = bot.room?.world;
  const scope = [
    // A Brick of a person's own has no room of its own: where it walks along or lives is looked in too
    { worlds: { some: { rooms: { some: { OR: [{ brickVisits: { some: { botId } } }, { brickHomes: { some: { botId } } }] } } } } },
    ...(botWorld ? [{ id: botWorld.universeId }] : []),
    ...(viewer ? [{ ownerId: viewer.id }] : []),
    ...(memberWorldIds.size ? [{ worlds: { some: { id: { in: [...memberWorldIds] } } } }] : []),
  ];
  const words = (ask.query ?? '').toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const hidden = await hiddenSystemOwnerId();
  const rooms = await prisma.room.findMany({
    where: one
      ? { slug: one.room, world: { slug: one.world, universe: { slug: one.universe } } }
      : { world: { universe: { OR: scope } } },
    select: {
      name: true,
      slug: true,
      description: true,
      isPublic: true,
      templateMap: { select: { previewImageUrl: true } },
      world: {
        select: {
          id: true,
          name: true,
          slug: true,
          isPublic: true,
          universeId: true,
          universe: { select: { name: true, slug: true, isPublic: true, ownerId: true } },
        },
      },
    },
  });

  // Bans are asked for once; each room is then checked against the ones covering its world
  const bans = user
    ? await prisma.ban.findMany({
        where: {
          AND: [
            { userId: user.id },
            { OR: [...new Map(rooms.map((room) => [room.world.id, room.world])).values()].map(bansCoveringWorld) },
          ],
        },
        select: { worldId: true, universeId: true },
      })
    : [];
  const banned = (world: { id: string; universeId: string }) =>
    bans.some(
      (ban) => ban.worldId === world.id || (!ban.worldId && (!ban.universeId || ban.universeId === world.universeId)),
    );

  const found = rooms.filter((room) => {
    const { universe } = room.world;
    // The built-in starting room is nobody's place, and System's spaces stay out of lists when they are hidden
    if (!one && universe.slug === 'default' && room.world.slug === 'default' && room.slug === 'default') return false;
    if (!one && hidden && universe.ownerId === hidden) return false;
    if (!canSeeRoom(room, viewer, memberWorldIds) || banned(room.world)) return false;
    const text = [room.name, room.world.name, universe.name, room.description ?? ''].join(' ').toLocaleLowerCase();
    return words.every((word) => text.includes(word));
  });

  const asked = words.join(' ');
  const rank = (room: (typeof found)[number]) =>
    (room.name.toLocaleLowerCase() === asked ? 4 : 0) +
    (botWorld && room.world.id === botWorld.id ? 2 : 0) +
    (memberWorldIds.has(room.world.id) || room.world.universe.ownerId === viewer?.id ? 1 : 0);
  found.sort((a, b) => rank(b) - rank(a) || a.name.localeCompare(b.name) || a.world.name.localeCompare(b.world.name));

  return found.slice(0, MAX_PLACES).map((room) => ({
    roomUrl: buildPlayUri(playBaseUrl(), room.world.universe.slug, room.world.slug, room.slug),
    room: room.name,
    world: room.world.name,
    universe: room.world.universe.name,
    ...(room.description ? { description: room.description } : {}),
    ...(room.templateMap?.previewImageUrl ? { pictureUrl: room.templateMap.previewImageUrl } : {}),
  }));
}
