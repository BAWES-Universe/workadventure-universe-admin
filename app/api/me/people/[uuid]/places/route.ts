import { NextRequest } from 'next/server';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { meOriginAllowed, meRespond } from '@/lib/me-route';
import { canSeeUniverse, canSeeWorld } from '@/lib/room-visibility';
import { hiddenSystemOwnerId, notSystemWorld } from '@/lib/system-user';
import { reportFailure } from '@/lib/report-failure';

export const dynamic = 'force-dynamic';

/** A list longer than this stops being something to read; the counts still say how many there are. */
const SHARED_LIMIT = 50;

const respond = (request: NextRequest, body: unknown, status = 200) => meRespond(request, body, status, 'GET, OPTIONS');

export async function OPTIONS(request: NextRequest) {
  return respond(request, {}, request.headers.get('origin') && meOriginAllowed(request) ? 204 : 403);
}

/**
 * What the game's direct message profile says about someone's places: how many universes they own, how many worlds
 * they are a member of, and the worlds you are both members of. The counts follow the same rule as their page in
 * Orbit: a private place you cannot see is neither named nor counted.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ uuid: string }> }) {
  if (!meOriginAllowed(request)) return respond(request, { error: 'Forbidden' }, 403);
  try {
    const viewer = await getSessionUser(request);
    if (!viewer) return respond(request, { error: 'Unauthorized' }, 401);

    const { uuid } = await params;
    const person = await prisma.user.findUnique({ where: { uuid }, select: { id: true } });
    if (!person) return respond(request, { error: 'Not found' }, 404);

    const hidden = await hiddenSystemOwnerId();
    // One snapshot, so "you're both members" was true at one moment even while memberships are changing
    const [viewerRows, memberships, owned] = await prisma.$transaction(
      [
        prisma.worldMember.findMany({ where: { userId: viewer.id }, select: { worldId: true } }),
        prisma.worldMember.findMany({
          where: { userId: person.id, world: notSystemWorld(hidden) },
          select: {
            world: {
              select: {
                id: true,
                name: true,
                isPublic: true,
                universe: { select: { name: true, isPublic: true, ownerId: true } },
              },
            },
          },
          orderBy: { world: { name: 'asc' } },
        }),
        prisma.universe.findMany({
          // As on their Orbit page: everything they own, System's included when the person is System
          where: { ownerId: person.id },
          select: { isPublic: true, ownerId: true, worlds: { select: { id: true } } },
        }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    const mine = new Set(viewerRows.map((row) => row.worldId));

    const self = viewer.id === person.id;
    const worlds = memberships
      .map((membership) => membership.world)
      .filter((world) => self || canSeeWorld(world, viewer, mine));
    const universes = owned.filter(
      (universe) => self || canSeeUniverse(universe, viewer, universe.worlds.some((world) => mine.has(world.id))),
    );
    const shared = self
      ? []
      : worlds
          .filter((world) => mine.has(world.id))
          .slice(0, SHARED_LIMIT)
          .map((world) => ({ id: world.id, name: world.name, universe: world.universe.name }));

    return respond(request, { universes: universes.length, worlds: worlds.length, shared });
  } catch (error) {
    console.error('[People] Places failed:', error);
    reportFailure('api/me/people/[uuid]/places', '[People] Places failed', error);
    return respond(request, { error: 'Failed to load places' }, 500);
  }
}
