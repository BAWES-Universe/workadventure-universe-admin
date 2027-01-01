import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { findUserByIdentifier } from '@/lib/user-identifier';
import { canSeeRoom } from '@/lib/room-visibility';
import { memberWorldIdsOf } from '@/lib/access-scope';
import { universesOfBrick } from '@/lib/brick-visit';
import { notExpired } from '@/lib/moderation';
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
  /** In a universe the person owns: their own room, which a Brick offers first. */
  yours?: true;
  /** In a world the person belongs to (a team's room), when the universe isn't theirs. */
  member?: true;
  /** The preview picture of the template the room was made from. A room with its own map link has none. */
  pictureUrl?: string;
}

export const MAX_PLACES = 5;

/**
 * The most rooms one read takes. The database leaves out what the person may not enter before this cuts, and when the
 * cut is met the rooms that rank first are read by themselves.
 */
const MAX_CANDIDATES = 500;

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
 * The rooms `userId` may enter that match, best first: one named exactly as asked, then the person's own, then those of
 * a world they belong to, then those of the Brick's world; among equals, the one they were in most. Null when there is no such Brick. A ban on an IP address is not
 * seen here, because no address is sent: entry itself still refuses it.
 *
 * "May enter" is the game's own rule: canSeeRoom (public, or theirs, or a world they belong to) and no ban covering
 * the world. Who somebody is counts only once they have signed in: `userId` is whatever the game was sent, and a
 * member's id is not a secret. So without `signedIn`, as for a guest or an unknown person, only public rooms are
 * given; a ban on the account found still counts. Looked in: the universe of the Brick's room (or of
 * where it walks or lives right now), and the universes the person owns or belongs to a world of. Never every universe
 * there is, whether asked by words or by address.
 *
 * `roomUrl` asks about that one room, and `query` is then not read; otherwise every word of `query` must be in the
 * room's, world's or universe's name or the room's description. The built-in starting room and hidden System spaces are
 * left out of a search only: by address they are answered, for a Brick that lives there gets its own room's picture so.
 */
export async function findPlaces(
  botId: string,
  userId: string,
  ask: { query?: string; roomUrl?: string; signedIn?: boolean },
): Promise<Place[] | null> {
  const bot = await prisma.bot.findUnique({
    where: { id: botId },
    select: { enabled: true, deletedAt: true, room: { select: { world: { select: { id: true, universeId: true } } } } },
  });
  // A Brick that is off or waits deleted is nowhere, as in `roomsHolding`
  if (!bot || !bot.enabled || bot.deletedAt) return null;

  const user = await findUserByIdentifier(userId);
  const account = ask.signedIn && user && !user.isGuest ? user : null;
  const viewer = account ? { id: account.id, isSuperAdmin: isSuperAdmin(account.email) } : null;
  const memberWorldIds = viewer ? await memberWorldIdsOf(viewer.id) : new Set<string>();

  const one = ask.roomUrl === undefined ? undefined : slugsOf(ask.roomUrl);
  if (ask.roomUrl !== undefined && !one) return [];

  const botWorld = bot.room?.world;
  // A Brick of a person's own has no room of its own: where it walks along or lives is looked in too
  const brickIn = [...new Set([...(botWorld ? [botWorld.universeId] : []), ...(await universesOfBrick(botId))])];
  const scope = [
    ...(brickIn.length ? [{ id: { in: brickIn } }] : []),
    ...(viewer ? [{ ownerId: viewer.id }] : []),
    ...(memberWorldIds.size ? [{ worlds: { some: { id: { in: [...memberWorldIds] } } } }] : []),
  ];
  // Bans are asked for once. One from everywhere leaves nothing to look for
  const bans = user
    ? await prisma.ban.findMany({
        where: { userId: user.id, isActive: true, OR: notExpired() },
        select: { worldId: true, universeId: true },
      })
    : [];
  if (bans.some((ban) => !ban.worldId && !ban.universeId)) return [];
  const bannedWorlds = bans.flatMap((ban) => (ban.worldId ? [ban.worldId] : []));
  const bannedUniverses = bans.flatMap((ban) => (!ban.worldId && ban.universeId ? [ban.universeId] : []));
  const banned = (world: { id: string; universeId: string }) =>
    bannedWorlds.includes(world.id) || bannedUniverses.includes(world.universeId);

  const words = (ask.query ?? '').toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const asked = words.join(' ');
  const hidden = await hiddenSystemOwnerId();
  const has = (word: string) => ({ contains: word, mode: 'insensitive' as const });
  const mine: Prisma.RoomWhereInput[] = viewer
    ? [
        { world: { universe: { ownerId: viewer.id } } },
        ...(memberWorldIds.size ? [{ worldId: { in: [...memberWorldIds] } }] : []),
      ]
    : [];
  // What canSeeRoom and the bans say, asked of the database too: a room the person may not enter never takes a place
  // under the limit from one they may
  const mayEnter: Prisma.RoomWhereInput[] = [
    ...(viewer?.isSuperAdmin
      ? []
      : [{ OR: [{ isPublic: true, world: { isPublic: true, universe: { isPublic: true } } }, ...mine] }]),
    ...(bannedWorlds.length ? [{ worldId: { notIn: bannedWorlds } }] : []),
    ...(bannedUniverses.length ? [{ world: { universeId: { notIn: bannedUniverses } } }] : []),
  ];
  const where: Prisma.RoomWhereInput = one
    ? { slug: one.room, world: { slug: one.world, universe: { slug: one.universe, OR: scope } }, AND: mayEnter }
    : {
        world: { universe: { OR: scope } },
        AND: [
          ...mayEnter,
          // The built-in starting room is nobody's place, and System's spaces stay out of lists when they are hidden
          { NOT: { slug: 'default', world: { slug: 'default', universe: { slug: 'default' } } } },
          ...(hidden ? [{ world: { universe: { ownerId: { not: hidden } } } }] : []),
          ...words.map((word) => ({
            OR: [{ name: has(word) }, { description: has(word) }, { world: { name: has(word) } }, { world: { universe: { name: has(word) } } }],
          })),
        ],
      };
  const read = (also?: Prisma.RoomWhereInput) =>
    prisma.room.findMany({
      where: also ? { AND: [where, also] } : where,
      orderBy: [{ name: 'asc' }, { world: { name: 'asc' } }, { id: 'asc' }],
      take: MAX_CANDIDATES,
      select: {
        id: true,
        name: true,
        slug: true,
        description: true,
        isPublic: true,
        mapUrl: true,
        templateMap: { select: { previewImageUrl: true, mapUrl: true } },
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

  let rooms = await read();
  if (rooms.length === MAX_CANDIDATES) {
    // More matches than one read takes: ask for those that rank first by themselves, so the cut never loses them
    const ranked = await Promise.all(
      [
        ...(asked ? [{ name: { equals: asked, mode: 'insensitive' as const } }] : []),
        ...(botWorld ? [{ worldId: botWorld.id }] : []),
        ...(mine.length ? [{ OR: mine }] : []),
      ].map(read),
    );
    rooms = [...new Map([...ranked.flat(), ...rooms].map((room) => [room.id, room])).values()];
  }

  const found = rooms.filter((room) => {
    const { universe } = room.world;
    if (!one && universe.slug === 'default' && room.world.slug === 'default' && room.slug === 'default') return false;
    if (!one && hidden && universe.ownerId === hidden) return false;
    if (!canSeeRoom(room, viewer, memberWorldIds) || banned(room.world)) return false;
    const text = [room.name, room.world.name, universe.name, room.description ?? ''].join(' ').toLocaleLowerCase();
    return one !== undefined || words.every((word) => text.includes(word));
  });

  const yours = (room: (typeof found)[number]) => !!viewer && room.world.universe.ownerId === viewer.id;
  const member = (room: (typeof found)[number]) => !yours(room) && memberWorldIds.has(room.world.id);
  const rank = (room: (typeof found)[number]) =>
    (room.name.toLocaleLowerCase() === asked ? 8 : 0) +
    (yours(room) ? 4 : 0) +
    (member(room) ? 2 : 0) +
    (botWorld && room.world.id === botWorld.id ? 1 : 0);
  // How often the person was in each: with several rooms of their own, the one they use most comes first
  const visits = new Map<string, number>(
    viewer && found.length > 1
      ? (
          await prisma.roomAccess.groupBy({
            by: ['roomId'],
            where: { userId: viewer.id, roomId: { in: found.map((room) => room.id) } },
            _count: { _all: true },
          })
        ).map((row) => [row.roomId, row._count._all])
      : [],
  );
  found.sort(
    (a, b) =>
      rank(b) - rank(a) ||
      (visits.get(b.id) ?? 0) - (visits.get(a.id) ?? 0) ||
      a.name.localeCompare(b.name) ||
      a.world.name.localeCompare(b.world.name),
  );

  return found.slice(0, MAX_PLACES).map((room) => ({
    roomUrl: buildPlayUri(playBaseUrl(), room.world.universe.slug, room.world.slug, room.slug),
    room: room.name,
    world: room.world.name,
    universe: room.world.universe.name,
    ...(room.description ? { description: room.description } : {}),
    ...(yours(room) ? { yours: true as const } : {}),
    ...(member(room) ? { member: true as const } : {}),
    // A room moved to its own map link keeps its template's id: that template's preview is no longer a picture of it
    ...(room.templateMap?.previewImageUrl && (!room.mapUrl || room.mapUrl === room.templateMap.mapUrl)
      ? { pictureUrl: room.templateMap.previewImageUrl }
      : {}),
  }));
}
