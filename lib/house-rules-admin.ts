/**
 * Reading and changing one place's house rules, for its admins.
 *
 * Who may change them follows roles (#314): a room takes "Create and edit rooms" in its world, a world takes "Create
 * and edit worlds" in it, and a universe takes owning it or being its Administrator. Super admins may too, as with a
 * place's other settings.
 */
import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUser, type SessionUser } from '@/lib/auth-session';
import { memberWorldIdsOf } from '@/lib/access-scope';
import { accessFor, allows, type Access } from '@/lib/role-access';
import { has } from '@/lib/permissions';
import { canSeeRoom, canSeeUniverse, canSeeWorld } from '@/lib/room-visibility';
import { failed, needs } from '@/lib/universe-route';
import { houseRulesChangeSchema, parseHouseRules, savedHouseRules, strictest, type HouseRules, type PlaceLevel } from '@/lib/house-rules';

interface Above {
  level: PlaceLevel;
  id: string;
  name: string;
  rules: HouseRules;
}

interface AdminPlace {
  name: string;
  rules: HouseRules;
  universeId: string;
  /** Null for a universe. */
  worldId: string | null;
  /** The levels over this one, universe first. */
  above: Above[];
  visible: (user: SessionUser, memberWorldIds: Set<string>) => boolean;
}

const universeSelect = { id: true, name: true, ownerId: true, isPublic: true, houseRules: true } as const;

async function findPlace(level: PlaceLevel, id: string): Promise<AdminPlace | null> {
  const over = (at: PlaceLevel, place: { id: string; name: string; houseRules: unknown }): Above => ({
    level: at,
    id: place.id,
    name: place.name,
    rules: parseHouseRules(place.houseRules),
  });
  if (level === 'universe') {
    const universe = await prisma.universe.findUnique({ where: { id }, select: { ...universeSelect, worlds: { select: { id: true } } } });
    if (!universe) return null;
    return {
      name: universe.name,
      rules: parseHouseRules(universe.houseRules),
      universeId: universe.id,
      worldId: null,
      above: [],
      visible: (user, member) => canSeeUniverse(universe, user, universe.worlds.some((world) => member.has(world.id))),
    };
  }
  if (level === 'world') {
    const world = await prisma.world.findUnique({
      where: { id },
      select: { id: true, name: true, isPublic: true, houseRules: true, universe: { select: universeSelect } },
    });
    if (!world) return null;
    return {
      name: world.name,
      rules: parseHouseRules(world.houseRules),
      universeId: world.universe.id,
      worldId: world.id,
      above: [over('universe', world.universe)],
      visible: (user, member) => canSeeWorld(world, user, member),
    };
  }
  const room = await prisma.room.findUnique({
    where: { id },
    select: {
      name: true,
      isPublic: true,
      houseRules: true,
      world: { select: { id: true, name: true, isPublic: true, houseRules: true, universe: { select: universeSelect } } },
    },
  });
  if (!room) return null;
  return {
    name: room.name,
    rules: parseHouseRules(room.houseRules),
    universeId: room.world.universe.id,
    worldId: room.world.id,
    above: [over('universe', room.world.universe), over('world', room.world)],
    visible: (user, member) => canSeeRoom(room, user, member),
  };
}

export function maySetHouseRules(user: { isSuperAdmin?: boolean }, access: Access, level: PlaceLevel, worldId: string | null): boolean {
  if (user.isSuperAdmin || access.full) return true;
  if (level === 'universe') return has(access.everywhere, 'ADMINISTRATOR');
  if (!worldId) return false;
  return allows(access, level === 'world' ? 'MANAGE_WORLDS' : 'MANAGE_ROOMS', { allWorlds: false, worldIds: [worldId] });
}

const NEEDED: Record<PlaceLevel, string> = {
  universe: 'owning the universe or Administrator',
  world: 'Create and edit worlds',
  room: 'Create and edit rooms',
};

/** The place, once the person asking may change its rules; otherwise the response that refuses them. */
async function adminPlace(request: NextRequest, level: PlaceLevel, id: string): Promise<AdminPlace | NextResponse> {
  const user = await getSessionUser(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const place = await findPlace(level, id);
  const access = place ? await accessFor(prisma, place.universeId, user) : null;
  // A place they can't see doesn't exist to them.
  if (!place || !access || !place.visible(user, await memberWorldIdsOf(user.id))) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }
  if (!maySetHouseRules(user, access, level, place.worldId)) return needs(NEEDED[level]);
  return place;
}

function answer(level: PlaceLevel, id: string, place: AdminPlace, rules: HouseRules) {
  return NextResponse.json(
    {
      level,
      id,
      name: place.name,
      rules,
      above: place.above,
      // What holds inside: the strictest of every level.
      effective: strictest(...place.above.map((over) => over.rules), rules),
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

type Params = { params: Promise<{ id: string }> };

/** GET and PATCH for /api/admin/{universes,worlds,rooms}/[id]/house-rules. */
export function houseRulesHandlers(level: PlaceLevel) {
  return {
    GET: async (request: NextRequest, { params }: Params) => {
      try {
        const { id } = await params;
        const place = await adminPlace(request, level, id);
        return place instanceof NextResponse ? place : answer(level, id, place, place.rules);
      } catch (error) {
        return failed(error, 'read the house rules');
      }
    },
    PATCH: async (request: NextRequest, { params }: Params) => {
      try {
        const { id } = await params;
        const place = await adminPlace(request, level, id);
        if (place instanceof NextResponse) return place;
        const change = houseRulesChangeSchema.parse(await request.json());
        return answer(level, id, place, await savedHouseRules(level, id, change));
      } catch (error) {
        return failed(error, 'save the house rules');
      }
    },
  };
}
