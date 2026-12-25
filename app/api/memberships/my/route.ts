import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { hiddenSystemOwnerId, notSystemWorld } from '@/lib/system-user';
import { lockedRoomCounts } from '@/lib/room-entry';

// GET /api/memberships/my - Get current user's world memberships
export async function GET(request: NextRequest) {
  try {
    const sessionUser = await getSessionUser(request);
    if (!sessionUser) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Never System's worlds once they are hidden
    const hidden = await hiddenSystemOwnerId();
    const memberships = await prisma.worldMember.findMany({
      where: {
        userId: sessionUser.id,
        world: notSystemWorld(hidden),
      },
      include: {
        world: {
          select: {
            id: true,
            name: true,
            slug: true,
            description: true,
            thumbnailUrl: true,
            universe: {
              select: {
                id: true,
                name: true,
                slug: true,
                ownerId: true,
              },
            },
            _count: {
              select: {
                rooms: true,
                members: true,
              },
            },
          },
        },
      },
      orderBy: { joinedAt: 'desc' },
    });

    // Get last visited dates
    const worldIds = memberships.map(m => m.worldId);
    const lastVisits = await prisma.roomAccess.findMany({
      where: {
        worldId: { in: worldIds },
        userId: sessionUser.id,
      },
      select: {
        worldId: true,
        accessedAt: true,
      },
      orderBy: { accessedAt: 'desc' },
    });

    // Group by worldId and get most recent
    const lastVisitMap = new Map<string, Date>();
    for (const visit of lastVisits) {
      const existing = lastVisitMap.get(visit.worldId);
      if (!existing || visit.accessedAt > existing) {
        lastVisitMap.set(visit.worldId, visit.accessedAt);
      }
    }

    // Calculate favorites counts for all worlds
    const favoritesByWorld = worldIds.length > 0
      ? await prisma.favorite.groupBy({
          by: ['worldId'],
          where: {
            // Stars on the place itself are counted apart; this is its rooms' stars.
            roomId: { not: null },
            worldId: { in: worldIds },
          },
          _count: {
            id: true,
          },
        })
      : [];
    
    const favoritesCountMap = new Map(
      favoritesByWorld.map((fb) => [fb.worldId!, fb._count.id])
    );

    const kept = await lockedRoomCounts(sessionUser, { worlds: worldIds });
    const membershipsWithLastVisit = memberships.map(membership => ({
      ...membership,
      lastVisited: lastVisitMap.get(membership.worldId) || null,
      isUniverseOwner: membership.world.universe.ownerId === sessionUser.id,
      world: {
        ...membership.world,
        _count: {
          ...membership.world._count,
          rooms: membership.world._count.rooms - (kept.get(membership.worldId) ?? 0),
          favorites: favoritesCountMap.get(membership.worldId) || 0,
        },
      },
    }));

    return NextResponse.json({ memberships: membershipsWithLastVisit });
  } catch (error) {
    console.error('Error fetching memberships:', error);
    return NextResponse.json(
      { error: 'Failed to fetch memberships' },
      { status: 500 }
    );
  }
}

