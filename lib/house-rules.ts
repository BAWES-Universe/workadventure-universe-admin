/**
 * House rules: what a universe, a world or a room makes quieter for everyone inside it (Ring and Friends, part 4).
 * A place can only make things quieter than a person's own settings, never louder, and where several levels set a
 * rule the strictest wins. A person's own settings (lib/people-settings.ts) still apply on top.
 *
 * "Inside" is where someone is right now: the room their game tab is in.
 */
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { parsePlayUri } from '@/lib/utils';

/** `members`: only members of the place that sets the rule. `off`: nobody. */
export type Limit = 'members' | 'off';
export type LimitKind = 'rings' | 'friendRequests';

export interface HouseRules {
  /** Rings (invites) to someone inside. `off` is a quiet room (or world, or universe). */
  rings?: Limit;
  /** Friend requests to someone inside. */
  friendRequests?: Limit;
  /** Nobody inside can be found by name. */
  findByName?: 'off';
  /** Where someone inside is shows as the world only, never the room. */
  hideRoomName?: true;
}

export type PlaceLevel = 'universe' | 'world' | 'room';

export interface Place {
  universe: { id: string; name: string; ownerId: string; rules: HouseRules };
  world: { id: string; name: string; rules: HouseRules };
  room: { id: string; name: string; rules: HouseRules };
}

const LEVELS: readonly PlaceLevel[] = ['universe', 'world', 'room'];

/** A change to one place's rules: only the fields sent change; null (or false) takes that rule away. */
export const houseRulesChangeSchema = z
  .object({
    rings: z.enum(['members', 'off']).nullable(),
    friendRequests: z.enum(['members', 'off']).nullable(),
    findByName: z.literal('off').nullable(),
    hideRoomName: z.boolean(),
  })
  .partial()
  .strict();
export type HouseRulesChange = z.infer<typeof houseRulesChangeSchema>;

const limitOf = (value: unknown): Limit | undefined => (value === 'members' || value === 'off' ? value : undefined);

/** Rules from a stored or sent value. Anything unknown is no rule. */
export function parseHouseRules(value: unknown): HouseRules {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  const rules: HouseRules = {};
  const rings = limitOf(raw.rings);
  if (rings) rules.rings = rings;
  const friendRequests = limitOf(raw.friendRequests);
  if (friendRequests) rules.friendRequests = friendRequests;
  if (raw.findByName === 'off') rules.findByName = 'off';
  if (raw.hideRoomName === true) rules.hideRoomName = true;
  return rules;
}

export function applyChange(current: HouseRules, change: HouseRulesChange): HouseRules {
  return parseHouseRules({ ...current, ...change });
}

const stricter = (a: Limit | undefined, b: Limit | undefined): Limit | undefined =>
  a === 'off' || b === 'off' ? 'off' : a ?? b;

/** Several levels' rules as one: the strictest of each. */
export function strictest(...all: HouseRules[]): HouseRules {
  return all.reduce<HouseRules>(
    (sum, rules) =>
      parseHouseRules({
        rings: stricter(sum.rings, rules.rings),
        friendRequests: stricter(sum.friendRequests, rules.friendRequests),
        findByName: sum.findByName ?? rules.findByName,
        hideRoomName: sum.hideRoomName || rules.hideRoomName,
      }),
    {},
  );
}

/** What holds in this room. */
export function effectiveRules(place: Place): HouseRules {
  return strictest(place.universe.rules, place.world.rules, place.room.rules);
}

/** The worlds and universes someone belongs to (their universe's owner belongs to all of it). */
export interface Memberships {
  userId: string | null;
  worldIds: ReadonlySet<string>;
  universeIds: ReadonlySet<string>;
}

export const NO_MEMBERSHIPS: Memberships = { userId: null, worldIds: new Set(), universeIds: new Set() };

/**
 * Whether someone may reach a person who is in these places. Each level that limits to members asks for membership of
 * that level (a universe rule: the universe; a world or room rule: the world). `off` anywhere wins.
 */
export function verdict(kind: LimitKind, places: readonly Place[], actor: Memberships): 'ok' | Limit {
  let answer: 'ok' | Limit = 'ok';
  for (const place of places) {
    const owner = actor.userId !== null && place.universe.ownerId === actor.userId;
    for (const level of LEVELS) {
      const limit = place[level].rules[kind];
      if (limit === 'off') return 'off';
      if (limit !== 'members' || owner) continue;
      const belongs = level === 'universe' ? actor.universeIds.has(place.universe.id) : actor.worldIds.has(place.world.id);
      if (!belongs) answer = 'members';
    }
  }
  return answer;
}

const placeSelect = {
  id: true,
  slug: true,
  name: true,
  houseRules: true,
  world: {
    select: {
      id: true,
      slug: true,
      name: true,
      houseRules: true,
      universe: { select: { id: true, slug: true, name: true, ownerId: true, houseRules: true } },
    },
  },
} satisfies Prisma.RoomSelect;

/** The places these room links point at. A link Orbit doesn't know (or a /_/ map) is left out: it has no rules. */
export async function placesAt(playUris: Iterable<string>): Promise<Map<string, Place>> {
  const slugs = new Map<string, { universe: string; world: string; room: string }>();
  for (const playUri of playUris) {
    try {
      slugs.set(playUri, parsePlayUri(playUri));
    } catch {
      // Not a Universe room link.
    }
  }
  const result = new Map<string, Place>();
  if (slugs.size === 0) return result;
  const rooms = await prisma.room.findMany({
    where: {
      OR: [...slugs.values()].map(({ universe, world, room }) => ({ slug: room, world: { slug: world, universe: { slug: universe } } })),
    },
    select: placeSelect,
  });
  for (const [playUri, wanted] of slugs) {
    const found = rooms.find(
      (room) => room.slug === wanted.room && room.world.slug === wanted.world && room.world.universe.slug === wanted.universe,
    );
    if (!found) continue;
    const { universe } = found.world;
    result.set(playUri, {
      universe: { id: universe.id, name: universe.name, ownerId: universe.ownerId, rules: parseHouseRules(universe.houseRules) },
      world: { id: found.world.id, name: found.world.name, rules: parseHouseRules(found.world.houseRules) },
      room: { id: found.id, name: found.name, rules: parseHouseRules(found.houseRules) },
    });
  }
  return result;
}

/** What someone belongs to among these places' worlds and universes. A guest (no account id) belongs to nothing. */
export async function membershipsOf(userId: string | null, places: readonly Place[]): Promise<Memberships> {
  if (!userId || places.length === 0) return { ...NO_MEMBERSHIPS, userId };
  const universeIds = [...new Set(places.map((place) => place.universe.id))];
  const [worlds, universes] = await Promise.all([
    prisma.worldMember.findMany({
      where: { userId, world: { universeId: { in: universeIds } } },
      select: { worldId: true, world: { select: { universeId: true } } },
    }),
    prisma.universeMember.findMany({ where: { userId, universeId: { in: universeIds } }, select: { universeId: true } }),
  ]);
  return {
    userId,
    worldIds: new Set(worlds.map((row) => row.worldId)),
    universeIds: new Set([...universes.map((row) => row.universeId), ...worlds.map((row) => row.world.universeId)]),
  };
}

/** Whether someone with this account id (null: a guest) may reach a person who is in these rooms. */
export async function reach(kind: LimitKind, actorUserId: string | null, playUris: readonly string[]): Promise<'ok' | Limit> {
  const places = [...(await placesAt(playUris)).values()];
  if (places.every((place) => !effectiveRules(place)[kind])) return 'ok';
  return verdict(kind, places, await membershipsOf(actorUserId, places));
}

const PLACE_TABLES: Record<PlaceLevel, Prisma.Sql> = {
  universe: Prisma.sql`"universes"`,
  world: Prisma.sql`"worlds"`,
  room: Prisma.sql`"rooms"`,
};

export async function savedHouseRules(level: PlaceLevel, id: string, change: HouseRulesChange): Promise<HouseRules> {
  const where = { id };
  const select = { houseRules: true };
  return prisma.$transaction(async (tx) => {
    // The place's row is held from the read to the write, so two changes made at the same moment both count.
    await tx.$queryRaw(Prisma.sql`SELECT 1 FROM ${PLACE_TABLES[level]} WHERE "id" = ${id} FOR NO KEY UPDATE`);
    const current =
      level === 'universe'
        ? await tx.universe.findUniqueOrThrow({ where, select })
        : level === 'world'
          ? await tx.world.findUniqueOrThrow({ where, select })
          : await tx.room.findUniqueOrThrow({ where, select });
    const rules = applyChange(parseHouseRules(current.houseRules), change);
    const data = { houseRules: Object.keys(rules).length ? (rules as Prisma.InputJsonValue) : Prisma.DbNull };
    if (level === 'universe') await tx.universe.update({ where, data });
    else if (level === 'world') await tx.world.update({ where, data });
    else await tx.room.update({ where, data });
    return rules;
  });
}
