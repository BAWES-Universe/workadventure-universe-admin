import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { findTryMap, tryRoomSlug } from '@/lib/try-map';

const body = z.object({
  mapId: z.string().min(1).max(64),
  worldId: z.string().min(1).max(64).optional(),
  from: z.enum(['try', 'check']).default('try'),
});

const select = { id: true, slug: true, universe: { select: { slug: true, ownerId: true } } } as const;

/** The world to walk in: the one asked for, or for a super admin with none, where they were last. */
async function worldFor(worldId: string | undefined, userId: string, superAdmin: boolean) {
  if (worldId) {
    return prisma.world.findFirst({
      where: {
        id: worldId,
        // Who may make a room here may walk a map here.
        ...(superAdmin ? {} : { OR: [{ universe: { ownerId: userId } }, { members: { some: { userId, tags: { has: 'admin' } } } }] }),
      },
      select,
    });
  }
  if (!superAdmin) return null;
  const last = await prisma.roomAccess.findFirst({
    where: { userId },
    orderBy: { accessedAt: 'desc' },
    select: { worldId: true },
  });
  if (last) {
    const world = await prisma.world.findUnique({ where: { id: last.worldId }, select });
    if (world) return world;
  }
  return prisma.world.findFirst({ orderBy: { createdAt: 'asc' }, select });
}

// POST /api/templates/gallery/try: the address where only you can walk through a map. Nothing is saved.
export async function POST(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const parsed = body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Choose a map and a world.' }, { status: 400 });
  const { mapId, worldId, from } = parsed.data;
  const superAdmin = !!user.isSuperAdmin;
  try {
    const map = await findTryMap(mapId, from, superAdmin);
    if (!map) return NextResponse.json({ error: 'That map is no longer listed.' }, { status: 404 });
    const world = await worldFor(worldId, user.id, superAdmin);
    if (!world) return NextResponse.json({ error: 'Choose a world you can make rooms in.' }, { status: 403 });
    const path = [world.universe.slug, world.slug, tryRoomSlug(from, map.id, user.id)].map(encodeURIComponent).join('/');
    return NextResponse.json({ path: `/@/${path}` });
  } catch (error) {
    console.error('Error preparing a walk-through:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
