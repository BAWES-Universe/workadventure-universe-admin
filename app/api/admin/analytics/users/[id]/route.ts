import { NextRequest, NextResponse } from 'next/server';
import { getViewer, isPrivileged, viewerUserId, unauthorizedResponse, forbiddenResponse } from '@/lib/access-scope';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { lockedRooms } from '@/lib/room-entry';
import { hiddenSystemOwnerId, notSystemUniverse } from '@/lib/system-user';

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
    // A user's access history is visible to that user and to privileged
    // viewers; IP addresses in it only to privileged viewers.
    const privileged = isPrivileged(viewer);
    if (!privileged && viewerUserId(viewer) !== id) {
      return forbiddenResponse();
    }
    const { searchParams } = new URL(request.url);
    const page = parseInt(searchParams.get('page') || '1');
    const limit = parseInt(searchParams.get('limit') || '50');
    const startDate = searchParams.get('startDate');
    const endDate = searchParams.get('endDate');
    
    const skip = (page - 1) * limit;
    
    // Build where clause
    const where: Prisma.RoomAccessWhereInput = {
      userId: id,
    };
    
    if (startDate || endDate) {
      where.accessedAt = {};
      if (startDate) where.accessedAt.gte = new Date(startDate);
      if (endDate) where.accessedAt.lte = new Date(endDate);
    }
    
    // Their own history leaves out a room since closed to them
    if (!privileged && viewer.kind === 'user') {
      const locked = await lockedRooms(viewer.user, { roomAccesses: { some: { userId: id } } });
      if (locked.size > 0) where.roomId = { notIn: [...locked] };
    }
    
    // Get total count
    const total = await prisma.roomAccess.count({ where });
    
    // Get paginated access history
    const accesses = await prisma.roomAccess.findMany({
      where,
      include: {
        universe: {
          select: {
            id: true,
            slug: true,
            name: true,
          },
        },
        world: {
          select: {
            id: true,
            slug: true,
            name: true,
          },
        },
        room: {
          select: {
            id: true,
            slug: true,
            name: true,
          },
        },
      },
      orderBy: { accessedAt: 'desc' },
      skip,
      take: limit,
    });
    
    // Get summary stats
    const firstAccess = await prisma.roomAccess.findFirst({
      where,
      orderBy: { accessedAt: 'asc' },
      select: { accessedAt: true },
    });
    
    const lastAccess = await prisma.roomAccess.findFirst({
      where,
      orderBy: { accessedAt: 'desc' },
      select: { accessedAt: true },
    });
    
    // Get most visited rooms, never System's once they are hidden
    const hidden = await hiddenSystemOwnerId();
    const roomStats = await prisma.roomAccess.groupBy({
      by: ['roomId'],
      where: hidden ? { ...where, universe: notSystemUniverse(hidden) } : where,
      _count: { roomId: true },
      orderBy: { _count: { roomId: 'desc' } },
      take: 5,
    });
    
    const roomIds = roomStats.map(r => r.roomId);
    const rooms = await prisma.room.findMany({
      where: { id: { in: roomIds } },
      select: {
        id: true,
        slug: true,
        name: true,
        world: {
          select: {
            slug: true,
            name: true,
            universe: {
              select: {
                slug: true,
                name: true,
              },
            },
          },
        },
      },
    });
    
    const mostVisitedRooms = roomStats.map(stat => {
      const room = rooms.find(r => r.id === stat.roomId);
      return {
        roomId: stat.roomId,
        count: stat._count.roomId,
        room: room ? {
          name: room.name,
          slug: room.slug,
          world: room.world.name,
          universe: room.world.universe.name,
        } : null,
      };
    });
    
    return NextResponse.json({
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      firstAccess: firstAccess?.accessedAt || null,
      lastAccess: lastAccess?.accessedAt || null,
      mostVisitedRooms,
      accesses: accesses.map(access => ({
        id: access.id,
        accessedAt: access.accessedAt,
        ...(privileged ? { ipAddress: access.ipAddress } : {}),
        isGuest: access.isGuest,
        isAuthenticated: access.isAuthenticated,
        hasMembership: access.hasMembership,
        membershipTags: access.membershipTags,
        universe: access.universe,
        world: access.world,
        room: access.room,
        playUri: access.playUri,
      })),
    });
  } catch (error) {
    console.error('Error fetching user analytics:', error);
    return NextResponse.json(
      { error: 'Failed to fetch user analytics' },
      { status: 500 }
    );
  }
}

