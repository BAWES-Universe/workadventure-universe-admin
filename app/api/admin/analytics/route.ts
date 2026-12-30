import { NextRequest, NextResponse } from 'next/server';
import { getViewer, isPrivileged, viewerUserId, unauthorizedResponse, forbiddenResponse } from '@/lib/access-scope';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { lockedRooms } from '@/lib/room-entry';
import { hiddenSystemOwnerId, notSystemUniverse } from '@/lib/system-user';

export async function GET(request: NextRequest) {
  try {
    const viewer = await getViewer(request);
    if (!viewer) {
      return unauthorizedResponse();
    }
    
    const { searchParams } = new URL(request.url);
    const universeId = searchParams.get('universeId');
    const worldId = searchParams.get('worldId');
    const roomId = searchParams.get('roomId');
    const userId = searchParams.get('userId');
    const startDate = searchParams.get('startDate');
    const endDate = searchParams.get('endDate');
    
    // Filtering by a person is limited to that person and privileged viewers.
    // The response carries only aggregate counts, so scope filters stay open
    // to any signed-in viewer.
    if (userId && !isPrivileged(viewer) && viewerUserId(viewer) !== userId) {
      return forbiddenResponse();
    }
    
    if (roomId && viewer.kind === 'user' && (await lockedRooms(viewer.user, { id: roomId })).size > 0) {
      return NextResponse.json({ error: 'Room not found' }, { status: 404 });
    }
    
    // Build where clause
    const where: Prisma.RoomAccessWhereInput = {};
    
    if (universeId) where.universeId = universeId;
    if (worldId) where.worldId = worldId;
    if (roomId) where.roomId = roomId;
    if (userId) where.userId = userId;
    // Totals across Universe leave System's spaces out once they are hidden; a universe, world or room asked for
    // by id is counted as asked.
    if (!universeId && !worldId && !roomId) {
      const hidden = await hiddenSystemOwnerId();
      if (hidden) where.universe = notSystemUniverse(hidden);
    }
    
    if (startDate || endDate) {
      where.accessedAt = {};
      if (startDate) where.accessedAt.gte = new Date(startDate);
      if (endDate) where.accessedAt.lte = new Date(endDate);
    }
    
    // Get total accesses
    const totalAccesses = await prisma.roomAccess.count({ where });
    
    // Get unique users (count distinct userId where not null + count distinct userUuid)
    const uniqueUserIds = await prisma.roomAccess.findMany({
      where: {
        ...where,
        userId: { not: null },
      },
      select: { userId: true },
      distinct: ['userId'],
    });
    
    const uniqueUserUuids = await prisma.roomAccess.findMany({
      where: {
        ...where,
        userUuid: { not: null },
      },
      select: { userUuid: true },
      distinct: ['userUuid'],
    });
    
    const uniqueUsers = new Set([
      ...uniqueUserIds.map(u => u.userId).filter(Boolean),
      ...uniqueUserUuids.map(u => u.userUuid).filter(Boolean),
    ]).size;
    
    // Get unique IPs
    const uniqueIps = await prisma.roomAccess.findMany({
      where,
      select: { ipAddress: true },
      distinct: ['ipAddress'],
    });
    
    // Get time series data (group by day) - simplified approach
    const allAccesses = await prisma.roomAccess.findMany({
      where,
      select: { accessedAt: true },
      orderBy: { accessedAt: 'desc' },
      take: 1000, // Limit for performance
    });
    
    // Group by day
    const timeSeriesMap = new Map<string, number>();
    allAccesses.forEach(access => {
      const date = access.accessedAt.toISOString().split('T')[0];
      timeSeriesMap.set(date, (timeSeriesMap.get(date) || 0) + 1);
    });
    
    const timeSeries = Array.from(timeSeriesMap.entries())
      .map(([date, count]) => ({ date, count }))
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-30); // Last 30 days
    
    return NextResponse.json({
      totalAccesses,
      uniqueUsers,
      uniqueIPs: uniqueIps.length,
      timeSeries,
    });
  } catch (error) {
    console.error('Error fetching analytics:', error);
    return NextResponse.json(
      { error: 'Failed to fetch analytics' },
      { status: 500 }
    );
  }
}

