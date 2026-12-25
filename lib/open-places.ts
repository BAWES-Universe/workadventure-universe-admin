import { Prisma } from '@prisma/client';
import type { SummaryKind } from '@/lib/activity-summaries';
import type { SessionUser } from '@/lib/auth-session';
import { prisma } from '@/lib/db';
import { buildLiveView, fetchPresenceSnapshot } from '@/lib/live-presence';
import {
  membersOf,
  numbersOf,
  placeNumbers,
  type PlaceNumbers,
  type PlaceRoom,
  roomsByIds,
  starsOfWorlds,
  universeFacts,
} from '@/lib/my-places';
import { andNotSystemOwnedSql, hiddenSystemOwnerId } from '@/lib/system-user';

/**
 * The places open to everyone, for the game's "Open to everyone" page and the popular rooms in Space: rooms, worlds and
 * universes, the most visited, the newest, or the ones with people in them now. The same places, in the same order, as
 * Orbit's own Discover lists.
 */

export type OpenKind = SummaryKind;
export type OpenSort = 'popular' | 'new' | 'live';

export const OPEN_PAGE_SIZE = 24;
/** The rooms Space shows by itself. */
export const POPULAR_ROOMS = 6;
/** The most of a list that can be paged through. */
const LISTED = 1000;

export interface OpenWorld extends PlaceNumbers {
  id: string;
  name: string;
  description: string | null;
  universe: { id: string; name: string };
  rooms: number;
  stars: number;
  starred: boolean;
  featured: boolean;
  /** Its most visited open room, whose map is its picture. */
  picture: string | null;
}

export interface OpenUniverse extends PlaceNumbers {
  id: string;
  name: string;
  description: string | null;
  worlds: number;
  members: number;
  stars: number;
  starred: boolean;
  featured: boolean;
  picture: string | null;
}

export type OpenPlaces =
  | { kind: 'rooms'; total: number; places: PlaceRoom[] }
  | { kind: 'worlds'; total: number; places: OpenWorld[] }
  | { kind: 'universes'; total: number; places: OpenUniverse[] };

const OPEN = Prisma.sql`w.is_public = true AND u.is_public = true`;

/** Open to everyone, without the built-in default places and System's own. */
function listSql(kind: OpenKind, sort: 'popular' | 'new', hidden: string | null): Prisma.Sql {
  const notSystem = andNotSystemOwnedSql(hidden);
  if (kind === 'rooms') {
    return Prisma.sql`
      SELECT r.id, COUNT(*) OVER () AS total
      FROM rooms r
      JOIN worlds w ON w.id = r.world_id
      JOIN universes u ON u.id = w.universe_id
      LEFT JOIN (SELECT room_id, COUNT(*) AS visits FROM room_accesses GROUP BY 1) a ON a.room_id = r.id
      WHERE r.is_public = true AND ${OPEN}
      AND NOT (u.slug = 'default' AND w.slug = 'default' AND r.slug = 'default') ${notSystem}
      ORDER BY ${sort === 'new' ? Prisma.sql`r.created_at DESC` : Prisma.sql`COALESCE(a.visits, 0) DESC, r.created_at DESC`}
      LIMIT ${LISTED}`;
  }
  if (kind === 'worlds') {
    return Prisma.sql`
      SELECT w.id, COUNT(*) OVER () AS total
      FROM worlds w
      JOIN universes u ON u.id = w.universe_id
      LEFT JOIN (SELECT world_id, COUNT(*) AS visits FROM room_accesses GROUP BY 1) a ON a.world_id = w.id
      WHERE ${OPEN}
      AND NOT (u.slug = 'default' AND w.slug = 'default') ${notSystem}
      ORDER BY ${sort === 'new' ? Prisma.sql`w.created_at DESC` : Prisma.sql`w.featured DESC, COALESCE(a.visits, 0) DESC, w.created_at DESC`}
      LIMIT ${LISTED}`;
  }
  return Prisma.sql`
    SELECT u.id, COUNT(*) OVER () AS total
    FROM universes u
    LEFT JOIN (SELECT universe_id, COUNT(*) AS visits FROM room_accesses GROUP BY 1) a ON a.universe_id = u.id
    WHERE u.is_public = true AND u.slug <> 'default' ${notSystem}
    ORDER BY ${sort === 'new' ? Prisma.sql`u.created_at DESC` : Prisma.sql`u.featured DESC, COALESCE(a.visits, 0) DESC, u.created_at DESC`}
    LIMIT ${LISTED}`;
}

interface Listed {
  ids: string[];
  total: number;
}
const CACHE_MS = 60_000;
const lists = new Map<string, { at: number; list: Promise<Listed> }>();

/** For tests: forget the shared lists. */
export function resetOpenPlacesCache(): void {
  lists.clear();
}

/**
 * The order of a whole list. It is the same for everyone and counts every visit there ever was, so it is made at most
 * once a minute. What is shown of each place is read fresh, so one that was made private meanwhile is left out.
 */
function listed(kind: OpenKind, sort: 'popular' | 'new', hidden: string | null): Promise<Listed> {
  const key = `${kind}:${sort}:${hidden ?? ''}`;
  const known = lists.get(key);
  if (known && Date.now() - known.at < CACHE_MS) return known.list;
  const list = prisma.$queryRaw<{ id: string; total: bigint | number }[]>(listSql(kind, sort, hidden)).then((rows) => ({
    ids: rows.map(({ id }) => id),
    total: Number(rows[0]?.total ?? 0),
  }));
  lists.set(key, { at: Date.now(), list });
  list.catch(() => lists.delete(key));
  return list;
}

/** The open places of a kind with people in them now, the fullest first. */
async function liveOnes(kind: OpenKind, viewer: SessionUser, hidden: string | null): Promise<Listed> {
  const snapshot = await fetchPresenceSnapshot();
  if (!snapshot) return { ids: [], total: 0 };
  const [{ places }, open] = await Promise.all([buildLiveView(snapshot, viewer), listed(kind, 'popular', hidden)]);
  const people = new Map<string, number>();
  for (const place of places) {
    const id = kind === 'rooms' ? place.roomId : kind === 'worlds' ? place.world.id : place.universe.id;
    people.set(id, (people.get(id) ?? 0) + place.count);
  }
  const ids = open.ids.filter((id) => people.has(id)).sort((a, b) => (people.get(b) ?? 0) - (people.get(a) ?? 0));
  return { ids, total: ids.length };
}

/** The most visited open room of each world or universe: its map stands for the whole place. */
async function pictures(kind: 'worlds' | 'universes', ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const place = kind === 'worlds' ? Prisma.sql`w.id` : Prisma.sql`u.id`;
  const rows = await prisma.$queryRaw<{ id: string; universe: string; world: string; room: string }[]>(Prisma.sql`
    SELECT DISTINCT ON (${place}) ${place} AS id, u.slug AS universe, w.slug AS world, r.slug AS room
    FROM rooms r
    JOIN worlds w ON w.id = r.world_id
    JOIN universes u ON u.id = w.universe_id
    LEFT JOIN (SELECT room_id, COUNT(*) AS visits FROM room_accesses GROUP BY 1) a ON a.room_id = r.id
    WHERE r.is_public = true AND ${OPEN} AND ${place} IN (${Prisma.join(ids)})
    ORDER BY ${place}, COALESCE(a.visits, 0) DESC, r.created_at`);
  return new Map(rows.map(({ id, universe, world, room }) => [id, `/@/${[universe, world, room].map(encodeURIComponent).join('/')}`]));
}

async function openWorlds(ids: string[], viewer: SessionUser): Promise<OpenWorld[]> {
  if (ids.length === 0) return [];
  const [rows, numbers, stars, mine, picture] = await Promise.all([
    prisma.world.findMany({
      where: { id: { in: ids }, isPublic: true, universe: { isPublic: true } },
      select: {
        id: true,
        name: true,
        description: true,
        featured: true,
        universe: { select: { id: true, name: true } },
        _count: { select: { rooms: { where: { isPublic: true } } } },
      },
    }),
    numbersOf('worlds', ids, viewer),
    starsOfWorlds(ids),
    prisma.favorite.findMany({ where: { userId: viewer.id, worldId: { in: ids }, roomId: null }, select: { worldId: true } }),
    pictures('worlds', ids),
  ]);
  const starred = new Set(mine.map(({ worldId }) => worldId));
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.flatMap((id) => {
    const world = byId.get(id);
    if (!world) return [];
    const { name, description, featured, universe, _count } = world;
    return {
      id,
      name,
      description,
      featured,
      universe,
      rooms: _count.rooms,
      stars: stars.get(id) ?? 0,
      starred: starred.has(id),
      picture: picture.get(id) ?? null,
      ...placeNumbers(numbers.get(id)),
    };
  });
}

async function openUniverses(ids: string[], viewer: SessionUser): Promise<OpenUniverse[]> {
  if (ids.length === 0) return [];
  const [rows, numbers, picture] = await Promise.all([
    prisma.universe.findMany({
      where: { id: { in: ids }, isPublic: true },
      select: {
        id: true,
        name: true,
        description: true,
        featured: true,
        ownerId: true,
        _count: { select: { members: true, worlds: { where: { isPublic: true } } } },
      },
    }),
    numbersOf('universes', ids, viewer),
    pictures('universes', ids),
  ]);
  const facts = await universeFacts(viewer, rows);
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.flatMap((id) => {
    const universe = byId.get(id);
    if (!universe) return [];
    const { name, description, featured, _count } = universe;
    return {
      id,
      name,
      description,
      featured,
      worlds: _count.worlds,
      members: membersOf(universe, facts),
      stars: facts.stars.get(id) ?? 0,
      starred: facts.starred.has(id),
      picture: picture.get(id) ?? null,
      ...placeNumbers(numbers.get(id)),
    };
  });
}

/** One page of the places open to everyone, the first page being 1. */
export async function openPlaces(viewer: SessionUser, kind: OpenKind, sort: OpenSort, page: number): Promise<OpenPlaces> {
  const hidden = await hiddenSystemOwnerId();
  const { ids, total } = sort === 'live' ? await liveOnes(kind, viewer, hidden) : await listed(kind, sort, hidden);
  const shown = ids.slice((page - 1) * OPEN_PAGE_SIZE, page * OPEN_PAGE_SIZE);
  if (kind === 'worlds') return { kind, total, places: await openWorlds(shown, viewer) };
  if (kind === 'universes') return { kind, total, places: await openUniverses(shown, viewer) };
  return { kind, total, places: (await roomsByIds(shown, viewer)).filter((room) => room.open) };
}

/** What Space shows of them by itself: the most visited rooms, and how many places of each kind there are. */
export async function openPlacesAtAGlance(viewer: SessionUser) {
  const hidden = await hiddenSystemOwnerId();
  const [rooms, worlds, universes] = await Promise.all([
    listed('rooms', 'popular', hidden),
    listed('worlds', 'popular', hidden),
    listed('universes', 'popular', hidden),
  ]);
  return {
    // A few more are read than are shown, for the ones that were made private in the last minute.
    popular: (await roomsByIds(rooms.ids.slice(0, POPULAR_ROOMS * 2), viewer)).filter((room) => room.open).slice(0, POPULAR_ROOMS),
    open: { rooms: rooms.total, worlds: worlds.total, universes: universes.total },
  };
}
