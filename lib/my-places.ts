import { Prisma } from '@prisma/client';
import { memberWorldIdsOf } from '@/lib/access-scope';
import type { SessionUser } from '@/lib/auth-session';
import { reachableBy } from '@/lib/contact';
import { prisma } from '@/lib/db';
import { findAccount, SEARCH_MAX_LENGTH, SEARCH_MIN_LENGTH, searchPeople } from '@/lib/friends';
import { canSeeRoom, canSeeUniverse } from '@/lib/room-visibility';
import { hiddenSystemOwnerId, notSystemRoom, notSystemUniverse, NOT_SYSTEM_USER } from '@/lib/system-user';

/**
 * Your places, for the game's Space tab: the universes you belong to with your role in each, the rooms you starred, the
 * rooms you were in lately, one universe's rooms by world, and one search over all of it. Every room here is one you could
 * enter (canSeeRoom): a room, world or universe that was made private meanwhile leaves the lists.
 */

export interface PlaceRoom {
  id: string;
  name: string;
  description: string | null;
  world: { id: string; name: string };
  universe: { id: string; name: string };
  /** Where the game goes: `/@/universe/world/room`. */
  playPath: string;
  stars: number;
  starred: boolean;
  /** Anyone may walk in: the room, its world and its universe are public. */
  open: boolean;
}

export interface PlaceUniverse {
  id: string;
  name: string;
  /** Highest role first. The owner's is Owner; empty for a universe you don't belong to (search). */
  roles: string[];
  owner: boolean;
  /** How many of its rooms you can enter. */
  rooms: number;
  /** How many people belong to it, its owner included. */
  members: number;
  starred: boolean;
}

export interface PlacePerson {
  id: string;
  uuid: string;
  name: string;
  woka: string[];
  friend: boolean;
  /** Whether you may write to them or invite them over without asking first (lib/contact.ts). */
  reachable: boolean;
  /** Where to write to them. Told only of the ones you may write to. */
  chatId?: string;
}

export interface PlaceWorld {
  id: string;
  name: string;
  description: string | null;
  /** Not only for its members. */
  open: boolean;
  /** You may make rooms in it. */
  canBuild: boolean;
  rooms: PlaceRoom[];
}

/** How many rooms you were in lately are shown, and how many of the newest visits are read to find them. */
export const RECENT_ROOMS = 6;
/** The most rooms you may change that are listed, the newest first. */
export const YOUR_ROOMS = 60;
const RECENT_VISITS_READ = 200;
/** The most of each kind a search answers with. */
export const FOUND_LIMIT = 20;
/** Rooms are filtered by who may see them after they are read: enough are read that a page is still full. */
const FOUND_READ = 100;

const roomSelect = {
  id: true,
  name: true,
  description: true,
  slug: true,
  isPublic: true,
  world: {
    select: {
      id: true,
      name: true,
      slug: true,
      isPublic: true,
      universe: { select: { id: true, name: true, slug: true, isPublic: true, ownerId: true } },
    },
  },
} satisfies Prisma.RoomSelect;
type RoomRow = Prisma.RoomGetPayload<{ select: typeof roomSelect }>;

/** The rows this person may see, in the order given, with their stars. */
async function toRooms(rows: RoomRow[], viewer: SessionUser): Promise<PlaceRoom[]> {
  const memberWorldIds = await memberWorldIdsOf(viewer.id, [...new Set(rows.map((room) => room.world.id))]);
  const visible = rows.filter((room) => canSeeRoom(room, viewer, memberWorldIds));
  if (visible.length === 0) return [];
  const ids = visible.map((room) => room.id);
  const [counts, mine] = await Promise.all([
    prisma.favorite.groupBy({ by: ['roomId'], where: { roomId: { in: ids } }, _count: { _all: true } }),
    prisma.favorite.findMany({ where: { userId: viewer.id, roomId: { in: ids } }, select: { roomId: true } }),
  ]);
  const stars = new Map(counts.map((row) => [row.roomId, row._count._all]));
  const starred = new Set(mine.map((row) => row.roomId));
  return visible.map((room) => ({
    id: room.id,
    name: room.name,
    description: room.description,
    world: { id: room.world.id, name: room.world.name },
    universe: { id: room.world.universe.id, name: room.world.universe.name },
    // Each slug encoded, so the game reads back the same three, whatever characters they hold.
    playPath: `/@/${[room.world.universe.slug, room.world.slug, room.slug].map(encodeURIComponent).join('/')}`,
    stars: stars.get(room.id) ?? 0,
    starred: starred.has(room.id),
    open: room.isPublic && room.world.isPublic && room.world.universe.isPublic,
  }));
}

const universeSelect = {
  id: true,
  name: true,
  ownerId: true,
  isPublic: true,
  worlds: { select: { id: true, isPublic: true, rooms: { select: { id: true, isPublic: true } } } },
  _count: { select: { members: true } },
} satisfies Prisma.UniverseSelect;
type UniverseRow = Prisma.UniverseGetPayload<{ select: typeof universeSelect }>;

/** How many rooms of this universe the viewer can enter. */
function roomsIn(universe: UniverseRow, viewer: SessionUser, memberWorldIds: Set<string>): number {
  const { isPublic, ownerId } = universe;
  return universe.worlds.reduce(
    (sum, world) =>
      sum +
      world.rooms.filter((room) =>
        canSeeRoom({ isPublic: room.isPublic, world: { id: world.id, isPublic: world.isPublic, universe: { isPublic, ownerId } } }, viewer, memberWorldIds),
      ).length,
    0,
  );
}

/** What a universe says about itself in a list, but for the roles. */
interface UniverseFacts {
  /** The ones the viewer starred. */
  starred: Set<string>;
  /** The ones whose owner is on their own list of members: anywhere else the owner is counted on top. */
  ownerListed: Set<string>;
}

async function universeFacts(viewer: SessionUser, universes: { id: string; ownerId: string }[]): Promise<UniverseFacts> {
  const ids = [...new Set(universes.map((universe) => universe.id))];
  if (ids.length === 0) return { starred: new Set(), ownerListed: new Set() };
  const [stars, owners] = await Promise.all([
    prisma.favorite.findMany({ where: { userId: viewer.id, universeId: { in: ids }, worldId: null, roomId: null }, select: { universeId: true } }),
    prisma.universeMember.findMany({
      where: { OR: universes.map((universe) => ({ universeId: universe.id, userId: universe.ownerId })) },
      select: { universeId: true },
    }),
  ]);
  return {
    starred: new Set(stars.flatMap((row) => row.universeId ?? [])),
    ownerListed: new Set(owners.map((row) => row.universeId)),
  };
}

const membersOf = (universe: { id: string; _count: { members: number } }, facts: UniverseFacts) =>
  universe._count.members + (facts.ownerListed.has(universe.id) ? 0 : 1);

/** The universes you own or joined, yours first, then the ones joined last. */
async function myUniverses(viewer: SessionUser, hidden: string | null): Promise<PlaceUniverse[]> {
  const [owned, joined] = await Promise.all([
    prisma.universe.findMany({
      where: { AND: [{ ownerId: viewer.id }, notSystemUniverse(hidden)] },
      select: universeSelect,
      orderBy: { createdAt: 'desc' },
    }),
    prisma.universeMember.findMany({
      where: { userId: viewer.id, universe: notSystemUniverse(hidden) },
      select: { universe: { select: universeSelect }, roles: { select: { role: { select: { name: true, position: true } } } } },
      orderBy: { joinedAt: 'desc' },
    }),
  ]);
  const given = new Map(
    joined.map((member) => [
      member.universe.id,
      [...member.roles].sort((a, b) => b.role.position - a.role.position).map(({ role }) => role.name),
    ]),
  );
  const ownedIds = new Set(owned.map((universe) => universe.id));
  const all = [...owned, ...joined.map((member) => member.universe).filter((universe) => !ownedIds.has(universe.id))];
  const [memberWorldIds, facts] = await Promise.all([
    memberWorldIdsOf(viewer.id, all.flatMap((universe) => universe.worlds.map((world) => world.id))),
    universeFacts(viewer, all),
  ]);
  return all.map((universe) => {
    const owner = universe.ownerId === viewer.id;
    const roles = given.get(universe.id) ?? [];
    return {
      id: universe.id,
      name: universe.name,
      roles: owner ? ['Owner', ...roles] : roles.length > 0 ? roles : ['Member'],
      owner,
      rooms: roomsIn(universe, viewer, memberWorldIds),
      members: membersOf(universe, facts),
      starred: facts.starred.has(universe.id),
    };
  });
}

/** Who may make and change rooms in a world: the owner of its universe, and its members who are Admin or Editor (canManageWorld). */
const BUILDERS = ['admin', 'editor'];

/** The rooms you may change, the newest first. */
async function yourRooms(viewer: SessionUser, hidden: string | null): Promise<PlaceRoom[]> {
  const rows = await prisma.room.findMany({
    where: {
      AND: [
        {
          OR: [
            { world: { universe: { ownerId: viewer.id } } },
            { world: { members: { some: { userId: viewer.id, tags: { hasSome: BUILDERS } } } } },
          ],
        },
        notSystemRoom(hidden),
      ],
    },
    select: roomSelect,
    orderBy: { createdAt: 'desc' },
    take: YOUR_ROOMS,
  });
  return toRooms(rows, viewer);
}

async function starredRooms(viewer: SessionUser, hidden: string | null): Promise<PlaceRoom[]> {
  const favorites = await prisma.favorite.findMany({
    where: { userId: viewer.id, roomId: { not: null }, room: notSystemRoom(hidden) },
    select: { room: { select: roomSelect } },
    orderBy: { favoritedAt: 'desc' },
  });
  return toRooms(favorites.flatMap(({ room }) => (room ? [room] : [])), viewer);
}

/** The rooms you were in last, each once, newest first. */
async function recentRooms(viewer: SessionUser, hidden: string | null): Promise<PlaceRoom[]> {
  const visits = await prisma.roomAccess.findMany({
    where: { userId: viewer.id },
    select: { roomId: true },
    orderBy: { accessedAt: 'desc' },
    take: RECENT_VISITS_READ,
  });
  const ids = [...new Set(visits.map((visit) => visit.roomId))];
  if (ids.length === 0) return [];
  const rows = await prisma.room.findMany({ where: { AND: [{ id: { in: ids } }, notSystemRoom(hidden)] }, select: roomSelect });
  const byId = new Map(rows.map((room) => [room.id, room]));
  const rooms = await toRooms(ids.flatMap((id) => byId.get(id) ?? []), viewer);
  return rooms.slice(0, RECENT_ROOMS);
}

export async function myPlaces(viewer: SessionUser) {
  const hidden = await hiddenSystemOwnerId();
  const [universes, starred, recent, yours] = await Promise.all([
    myUniverses(viewer, hidden),
    starredRooms(viewer, hidden),
    recentRooms(viewer, hidden),
    yourRooms(viewer, hidden),
  ]);
  // `staff`: one of the people who run Universe itself, who find their own pages in You.
  return { universes, starred, recent, yours, staff: viewer.isSuperAdmin };
}

/** The room at `/@/universe/world/room`. Null when there is none this person may see. */
export async function placeAt(viewer: SessionUser, playPath: string): Promise<PlaceRoom | null> {
  const slugs = /^\/@\/([^/]+)\/([^/]+)\/([^/]+)\/?$/.exec(playPath)?.slice(1);
  if (!slugs) return null;
  let names: string[];
  try {
    names = slugs.map(decodeURIComponent);
  } catch {
    return null;
  }
  const [universe, world, room] = names;
  const row = await prisma.room.findFirst({ where: { slug: room, world: { slug: world, universe: { slug: universe } } }, select: roomSelect });
  return row ? ((await toRooms([row], viewer))[0] ?? null) : null;
}

/** One universe's rooms by world, oldest world and room first. Null when there is none this person may see. */
export async function placesOfUniverse(viewer: SessionUser, universeId: string) {
  const hidden = await hiddenSystemOwnerId();
  const universe = await prisma.universe.findFirst({
    where: { AND: [{ id: universeId }, notSystemUniverse(hidden)] },
    select: {
      id: true,
      name: true,
      isPublic: true,
      ownerId: true,
      worlds: {
        select: {
          id: true,
          name: true,
          description: true,
          isPublic: true,
          members: { where: { userId: viewer.id }, select: { tags: true } },
        },
        orderBy: { createdAt: 'asc' },
      },
      members: { where: { userId: viewer.id }, select: { roles: { select: { role: { select: { name: true, position: true } } } } } },
      _count: { select: { members: true } },
    },
  });
  if (!universe) return null;
  const memberWorldIds = await memberWorldIdsOf(viewer.id, universe.worlds.map((world) => world.id));
  const joined = memberWorldIds.size > 0 || universe.members.length > 0;
  if (!canSeeUniverse(universe, viewer, joined)) return null;
  const owner = universe.ownerId === viewer.id;
  const rows = await prisma.room.findMany({
    where: { world: { universeId: universe.id } },
    select: roomSelect,
    orderBy: [{ world: { createdAt: 'asc' } }, { createdAt: 'asc' }],
  });
  const [visible, facts] = await Promise.all([toRooms(rows, viewer), universeFacts(viewer, [universe])]);
  const worlds = universe.worlds.map(
    (world): PlaceWorld => ({
      id: world.id,
      name: world.name,
      description: world.description,
      open: world.isPublic && universe.isPublic,
      canBuild: owner || world.members.some((member) => member.tags.some((tag) => BUILDERS.includes(tag))),
      rooms: visible.filter((room) => room.world.id === world.id),
    }),
  );
  const roles = universe.members
    .flatMap((member) => member.roles.map(({ role }) => role))
    .sort((a, b) => b.position - a.position)
    .map((role) => role.name);
  return {
    universe: {
      id: universe.id,
      name: universe.name,
      roles: owner ? ['Owner', ...roles] : roles.length > 0 ? roles : joined ? ['Member'] : [],
      owner,
      rooms: visible.length,
      members: membersOf(universe, facts),
      starred: facts.starred.has(universe.id),
    } satisfies PlaceUniverse,
    // An empty world shows only to who can make its first room.
    worlds: worlds.filter((world) => world.rooms.length > 0 || world.canBuild),
  };
}

const contains = (text: string) => ({ contains: text, mode: 'insensitive' as const });

/** Universes, rooms and people by name. A world's name finds its rooms, and so does a universe's. */
export async function searchPlaces(viewer: SessionUser, query: string) {
  const text = query.trim();
  if (text === '') return { universes: [], rooms: [], people: [] };
  const hidden = await hiddenSystemOwnerId();
  const [universeRows, roomRows, people] = await Promise.all([
    prisma.universe.findMany({
      where: { AND: [{ OR: [{ name: contains(text) }, { description: contains(text) }] }, notSystemUniverse(hidden)] },
      select: universeSelect,
      orderBy: { name: 'asc' },
      take: FOUND_READ,
    }),
    prisma.room.findMany({
      where: {
        AND: [
          {
            OR: [
              { name: contains(text) },
              { description: contains(text) },
              { world: { name: contains(text) } },
              { world: { universe: { name: contains(text) } } },
            ],
          },
          // Read only what may be shown, so a page is not used up by rooms that are then left out.
          ...(viewer.isSuperAdmin
            ? []
            : [
                {
                  OR: [
                    { isPublic: true, world: { isPublic: true, universe: { isPublic: true } } },
                    { world: { universe: { ownerId: viewer.id } } },
                    { world: { members: { some: { userId: viewer.id } } } },
                  ],
                },
              ]),
          notSystemRoom(hidden),
        ],
      },
      select: roomSelect,
      orderBy: { name: 'asc' },
      take: FOUND_READ,
    }),
    findPeople(viewer, text),
  ]);
  const [memberWorldIds, joined, rooms, facts] = await Promise.all([
    memberWorldIdsOf(viewer.id, universeRows.flatMap((universe) => universe.worlds.map((world) => world.id))),
    prisma.universeMember.findMany({
      where: { userId: viewer.id, universeId: { in: universeRows.map((universe) => universe.id) } },
      select: { universeId: true },
    }),
    toRooms(roomRows, viewer),
    universeFacts(viewer, universeRows),
  ]);
  const joinedIds = new Set(joined.map((row) => row.universeId));
  return {
    universes: universeRows
      .filter((universe) =>
        canSeeUniverse(universe, viewer, joinedIds.has(universe.id) || universe.worlds.some((world) => memberWorldIds.has(world.id))),
      )
      .slice(0, FOUND_LIMIT)
      .map((universe) => ({
        id: universe.id,
        name: universe.name,
        roles: [],
        owner: universe.ownerId === viewer.id,
        rooms: roomsIn(universe, viewer, memberWorldIds),
        members: membersOf(universe, facts),
        starred: facts.starred.has(universe.id),
      })),
    rooms: byWhatMatched(rooms, text).slice(0, FOUND_LIMIT),
    people,
  };
}

/**
 * People by name, as Friends finds them: not someone who turned that off, nor anyone you blocked or who blocked you. An
 * email address or an account id finds nobody.
 */
async function findPeople(viewer: SessionUser, text: string): Promise<PlacePerson[]> {
  const me = await findAccount(viewer.uuid);
  if (!me || text.length < SEARCH_MIN_LENGTH || text.length > SEARCH_MAX_LENGTH) return [];
  const found = (await searchPeople(me, text)).slice(0, FOUND_LIMIT);
  const accounts = await prisma.user.findMany({
    where: { AND: [{ uuid: { in: found.map((person) => person.uuid) } }, NOT_SYSTEM_USER] },
    select: { id: true, uuid: true, matrixChatId: true },
  });
  const idOf = new Map(accounts.map((account) => [account.uuid, account.id]));
  const chatIdOf = new Map(accounts.map((account) => [account.id, account.matrixChatId]));
  const reachable = await reachableBy(me.id, [...idOf.values()]);
  return found.flatMap((person) => {
    const id = idOf.get(person.uuid);
    if (id === undefined) return [];
    return {
      id,
      uuid: person.uuid,
      name: person.name ?? '',
      woka: person.characterTextures.map((layer) => layer.url),
      friend: person.relationship === 'friends',
      reachable: reachable.has(id),
      ...(reachable.has(id) ? { chatId: chatIdOf.get(id) ?? undefined } : {}),
    };
  });
}

/** A room called what was typed comes before one whose world or universe is. */
function byWhatMatched(rooms: PlaceRoom[], text: string): PlaceRoom[] {
  const word = text.toLocaleLowerCase();
  const rank = (room: PlaceRoom) => (room.name.toLocaleLowerCase().startsWith(word) ? 0 : room.name.toLocaleLowerCase().includes(word) ? 1 : 2);
  return [...rooms].sort((a, b) => rank(a) - rank(b));
}

/**
 * Stars a room, or takes the star back. Saying it twice changes nothing, so a tap whose answer got lost can be sent
 * again. Null when there is no such room for this person.
 */
export async function starRoom(viewer: SessionUser, roomId: string, starred: boolean): Promise<{ starred: boolean; stars: number } | null> {
  const room = await prisma.room.findUnique({ where: { id: roomId }, select: roomSelect });
  if (!room) return null;
  if (!starred) {
    // A star can always be taken back, also from a room you can't enter any more.
    await prisma.favorite.deleteMany({ where: { userId: viewer.id, roomId } });
  } else {
    if (!canSeeRoom(room, viewer, await memberWorldIdsOf(viewer.id, [room.world.id]))) return null;
    await prisma.$transaction(async (tx) => {
      // Two taps at once would give two stars: the second one waits here, and then finds the first one's.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`star:${viewer.id}:${roomId}`}, 0))`;
      if (await tx.favorite.findFirst({ where: { userId: viewer.id, roomId }, select: { id: true } })) return;
      await tx.favorite.create({ data: { userId: viewer.id, roomId, worldId: room.world.id, universeId: room.world.universe.id } });
    });
  }
  return { starred, stars: await prisma.favorite.count({ where: { roomId } }) };
}

/**
 * Stars a universe, or takes the star back. Again changes nothing. Null when there is no such universe for this person.
 * Orbit's own star on a universe is the same one.
 */
export async function starUniverse(viewer: SessionUser, universeId: string, starred: boolean): Promise<{ starred: boolean } | null> {
  const mine = { userId: viewer.id, universeId, worldId: null, roomId: null };
  if (!starred) {
    await prisma.favorite.deleteMany({ where: mine });
    return { starred };
  }
  const universe = await prisma.universe.findUnique({
    where: { id: universeId },
    select: { isPublic: true, ownerId: true, worlds: { select: { id: true } }, members: { where: { userId: viewer.id }, select: { id: true } } },
  });
  if (!universe) return null;
  const joined = universe.members.length > 0 || (await memberWorldIdsOf(viewer.id, universe.worlds.map((world) => world.id))).size > 0;
  if (!canSeeUniverse(universe, viewer, joined)) return null;
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`star:${viewer.id}:${universeId}`}, 0))`;
    if (await tx.favorite.findFirst({ where: mine, select: { id: true } })) return;
    await tx.favorite.create({ data: { userId: viewer.id, universeId } });
  });
  return { starred };
}
