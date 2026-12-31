import { NextRequest, NextResponse } from 'next/server';
import { getViewer, isPrivileged, memberWorldIdsOf, viewerUserId, unauthorizedResponse } from '@/lib/access-scope';
import { canSeeUniverse, canSeeWorld } from '@/lib/room-visibility';
import { prisma } from '@/lib/db';
import { wokaLayersFor } from '@/lib/woka-avatar';
import { viewerWorldId } from '@/lib/viewer-world';
import { hiddenSystemOwnerId, notSystemWorld } from '@/lib/system-user';
import { lockedRoomCounts } from '@/lib/room-entry';

// GET /api/admin/users/[id] - Get a single user
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const viewer = await getViewer(request);
    if (!viewer) {
      return unauthorizedResponse();
    }
    
    const { id } = await params;
    // Contact details are visible to privileged viewers and to the user
    // themselves; the last known IP address only to privileged viewers.
    const privileged = isPrivileged(viewer);
    const isSelf = viewerUserId(viewer) === id;
    const canSeeContact = privileged || isSelf;
    // Their memberships leave out System's worlds once they are hidden
    const hidden = await hiddenSystemOwnerId();
    const user = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        uuid: true,
        name: true,
        email: canSeeContact,
        matrixChatId: canSeeContact,
        lastIpAddress: privileged,
        isGuest: true,
        createdAt: true,
        updatedAt: true,
        visitCard: true,
        ownedUniverses: {
          select: {
            id: true,
            slug: true,
            name: true,
            description: true,
            thumbnailUrl: true,
            isPublic: true,
            createdAt: true,
            _count: {
              select: {
                worlds: true,
              },
            },
            worlds: {
              select: {
                id: true,
                isPublic: true,
                _count: {
                  select: {
                    rooms: true,
                    members: true,
                  },
                },
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        },
        worldMemberships: {
          where: { world: notSystemWorld(hidden) },
          include: {
            world: {
              select: {
                id: true,
                slug: true,
                name: true,
                description: true,
                thumbnailUrl: true,
                isPublic: true,
                universe: {
                  select: {
                    id: true,
                    slug: true,
                    name: true,
                    isPublic: true,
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
        },
        _count: {
          select: {
            ownedUniverses: true,
            worldMemberships: { where: { world: notSystemWorld(hidden) } },
            bans: true,
            favorites: true,
            avatars: true,
          },
        },
      },
    });
    
    if (!user) {
      return NextResponse.json(
        { error: 'User not found' },
        { status: 404 }
      );
    }
    
    // Someone else's private universes and worlds stay off their profile, unless the viewer can see them anyway
    if (!privileged && !isSelf) {
      const sessionViewer = viewer.kind === 'user' ? viewer.user : null;
      const viewerWorldIds = sessionViewer ? await memberWorldIdsOf(sessionViewer.id) : new Set<string>();
      user.ownedUniverses = user.ownedUniverses
        .filter((universe) =>
          canSeeUniverse(
            { isPublic: universe.isPublic, ownerId: id },
            sessionViewer,
            universe.worlds.some((world) => viewerWorldIds.has(world.id)),
          ),
        )
        .map((universe) => {
          // A private world inside a place they can see stays out of the counts too
          const worlds = universe.worlds.filter((world) =>
            canSeeWorld(
              { id: world.id, isPublic: world.isPublic, universe: { isPublic: universe.isPublic, ownerId: id } },
              sessionViewer,
              viewerWorldIds,
            ),
          );
          return { ...universe, worlds, _count: { ...universe._count, worlds: worlds.length } };
        });
      user.worldMemberships = user.worldMemberships.filter((membership) =>
        canSeeWorld(membership.world, sessionViewer, viewerWorldIds),
      );
      user._count = {
        ...user._count,
        ownedUniverses: user.ownedUniverses.length,
        worldMemberships: user.worldMemberships.length,
      };
    }

    // Calculate total rooms, members, and favorites counts for each universe
    const universeIds = user.ownedUniverses.map((u: any) => u.id);
    const favoritesByUniverse = universeIds.length > 0
      ? await prisma.favorite.groupBy({
          by: ['universeId'],
          where: {
            // Stars on the place itself are counted apart; this is its rooms' stars.
            roomId: { not: null },
            universeId: { in: universeIds },
          },
          _count: {
            id: true,
          },
        })
      : [];
    
    const favoritesCountMap = new Map(
      favoritesByUniverse.map((fb) => [fb.universeId!, fb._count.id])
    );

    // Calculate favorites counts for all worlds in worldMemberships
    const worldIds = user.worldMemberships.map((wm: any) => wm.world.id);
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
    
    const worldFavoritesCountMap = new Map(
      favoritesByWorld.map((fb) => [fb.worldId!, fb._count.id])
    );

    // Rooms open to chosen roles only are not counted for people they are kept from
    const kept = viewer.kind === 'user'
      ? await lockedRoomCounts(viewer.user, {
          worlds: [...new Set([...worldIds, ...user.ownedUniverses.flatMap((universe: any) => universe.worlds?.map((world: any) => world.id) ?? [])])],
        })
      : new Map<string, number>();
    const userWithCounts = {
      ...user,
      // Their Woka, for the profile's avatar; empty when they never picked one.
      woka: await wokaLayersFor(user.id, await viewerWorldId(request, viewer).catch(() => undefined)).catch(() => []),
      ownedUniverses: user.ownedUniverses.map((universe: any) => {
        const worlds = universe.worlds?.map((world: any) => ({
          _count: { ...world._count, rooms: (world._count?.rooms || 0) - (kept.get(world.id) ?? 0) },
        }));
        const totalRooms = worlds?.reduce((sum: number, world: any) => sum + world._count.rooms, 0) || 0;
        const totalMembers = universe.worlds?.reduce((sum: number, world: any) => sum + (world._count?.members || 0), 0) || 0;
        const totalFavorites = favoritesCountMap.get(universe.id) || 0;
        return {
          ...universe,
          // Counts only; the world ids above were just for the visibility check
          worlds,
          _count: {
            ...universe._count,
            rooms: totalRooms,
            members: totalMembers,
            favorites: totalFavorites,
          },
        };
      }),
      worldMemberships: user.worldMemberships.map((membership: any) => ({
        ...membership,
        world: {
          ...membership.world,
          _count: {
            ...membership.world._count,
            rooms: (membership.world._count?.rooms || 0) - (kept.get(membership.world.id) ?? 0),
            favorites: worldFavoritesCountMap.get(membership.world.id) || 0,
          },
        },
      })),
    };
    
    return NextResponse.json(userWithCounts);
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    console.error('Error fetching user:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

