import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getViewer } from '@/lib/access-scope';
import { prisma } from '@/lib/db';
import { editsRoomsIn, entryRoles, nextEnterRoleIds } from '@/lib/room-entry';
import { CLOSED_ROOM_SELECT, hiddenFrom, peopleInside, whoCannotStay, type ClosedRoom } from '@/lib/room-turn-away';
import { wokaLayersForMany } from '@/lib/woka-avatar';

type Params = { params: Promise<{ id: string }> };

/** "Who can enter" is for the people who can save the room: its universe's owner, its editors and super admins. */
async function editable(request: NextRequest, id: string) {
  const viewer = await getViewer(request);
  if (!viewer) return { error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };
  const user = viewer.kind === 'user' ? viewer.user : null;
  const room: ClosedRoom | null = await prisma.room.findUnique({ where: { id }, select: CLOSED_ROOM_SELECT });
  const allowed =
    !!room &&
    (!user || user.isSuperAdmin || room.world.universe.ownerId === user.id || (await editsRoomsIn(user.id, room.world.id)));
  if (!room || !allowed) return { error: NextResponse.json({ error: 'Room not found' }, { status: 404 }) };
  const offered = await entryRoles(room.world.universeId, user ?? { id: '', isSuperAdmin: true });
  return { room, offered, viewerId: user?.id ?? null };
}

/** GET /api/admin/rooms/[id]/entry - the roles "Who can enter" offers, and how many saved ones are kept from view. */
export async function GET(request: NextRequest, { params }: Params) {
  const { id } = await params;
  const found = await editable(request, id);
  if (found.error) return found.error;
  const { room, offered } = found;
  return NextResponse.json({
    roles: offered.roles,
    hidden: room.enterRoleIds.filter((role) => offered.hidden.has(role)).length,
  });
}

const changeSchema = z.object({ isPublic: z.boolean(), enterRoleIds: z.array(z.string().min(1)).max(250).optional() });

/**
 * POST /api/admin/rooms/[id]/entry - who is inside now and would have to leave if the room were saved like this.
 * Nothing is changed.
 */
export async function POST(request: NextRequest, { params }: Params) {
  const { id } = await params;
  const found = await editable(request, id);
  if (found.error) return found.error;
  const { room, offered, viewerId } = found;
  const parsed = changeSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Validation error' }, { status: 400 });
  const { isPublic, enterRoleIds } = parsed.data;
  const next = enterRoleIds ? nextEnterRoleIds(enterRoleIds, room.enterRoleIds, offered) : room.enterRoleIds;
  if (!next) return NextResponse.json({ error: 'Choose roles from this universe.' }, { status: 400 });
  const restricted = !isPublic && next.length > 0;
  const nobody = { leaving: [], unnamed: 0, restricted };
  if (isPublic) return NextResponse.json(nobody);

  const talking = new Set<string>();
  const inside = await peopleInside(room, talking);
  // Silence from the game is not an empty room: the screen says it could not check
  if (inside === null) return NextResponse.json({ ...nobody, unknown: true });
  const leaving = await whoCannotStay({ ...room, isPublic, enterRoleIds: next }, inside);
  if (leaving.length === 0) return NextResponse.json(nobody);

  const hidden = await hiddenFrom(viewerId, leaving.flatMap((person) => (person.userId ? [person.userId] : [])));
  const named = leaving.filter((person) => !person.userId || !hidden.has(person.userId));
  const userIds = named.flatMap((person) => (person.userId ? [person.userId] : []));
  const [faces, memberships, roles] = await Promise.all([
    wokaLayersForMany(userIds).catch(() => new Map<string, string[]>()),
    prisma.worldMember.findMany({ where: { worldId: room.world.id, userId: { in: userIds } }, select: { userId: true, tags: true } }),
    prisma.role.findMany({
      where: { universeId: room.world.universeId },
      select: { id: true, key: true, name: true, color: true },
      orderBy: { position: 'desc' },
    }),
  ]);
  const shown = new Set(offered.roles.map((role) => role.id));
  const tags = new Map(memberships.map((row) => [row.userId, row.tags]));
  return NextResponse.json({
    restricted,
    // People who don't share where they are leave too, and are only counted
    unnamed: leaving.length - named.length,
    leaving: named.map((person) => {
      const role = person.userId ? roles.find((r) => shown.has(r.id) && tags.get(person.userId!)?.includes(r.key)) : undefined;
      return {
        name: person.name || 'Guest',
        woka: (person.userId && faces.get(person.userId)) || [],
        role: role ? { name: role.name, color: role.color } : null,
        inTalk: talking.has(person.userUuid),
      };
    }),
  });
}
