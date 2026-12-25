import { NextRequest, NextResponse } from 'next/server';
import { getViewer, accessDetailFor, detailForRecord, redactAccess, unauthorizedResponse } from '@/lib/access-scope';
import { prisma } from '@/lib/db';
import { lockedRooms } from '@/lib/room-entry';
import { withWokas } from '@/lib/woka-avatar';
import { viewerWorldId } from '@/lib/viewer-world';
import { utcHourBucketsFor } from '@/lib/analytics-hours';
import { viewerWasLast } from '@/lib/analytics-viewer';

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
    // A room open to chosen roles only does not exist for somebody it keeps out, its visits included
    if (viewer.kind !== 'admin-token' && (await lockedRooms(viewer.user, { id })).size > 0) {
      return NextResponse.json({ error: 'Room not found' }, { status: 404 });
    }
    const { searchParams } = new URL(request.url);
    const page = parseInt(searchParams.get('page') || '1');
    const limit = parseInt(searchParams.get('limit') || '50');
    const skip = (page - 1) * limit;
    
    // Get total accesses for this room
    const totalAccesses = await prisma.roomAccess.count({
      where: { roomId: id },
    });
    
    // Get unique users
    const uniqueUserIds = await prisma.roomAccess.findMany({
      where: {
        roomId: id,
        userId: { not: null },
      },
      select: { userId: true },
      distinct: ['userId'],
    });
    
    const uniqueUserUuids = await prisma.roomAccess.findMany({
      where: {
        roomId: id,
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
      where: { roomId: id },
      select: { ipAddress: true },
      distinct: ['ipAddress'],
    });
    
    // Peak: every access this room has ever had, counted by UTC hour in the database (busiest first). The client shows the
    // busiest bucket on the viewer's own clock; it never recomputes a peak from one page of recent activity.
    const peakTimes = await utcHourBucketsFor('room', id);
    
    // Get recent activity with pagination
    const recentActivity = await prisma.roomAccess.findMany({
      where: { roomId: id },
      orderBy: { accessedAt: 'desc' },
      skip,
      take: limit,
    });
    
    // Get total count for pagination
    const totalRecentActivity = await prisma.roomAccess.count({
      where: { roomId: id },
    });
    
    // Get last visited by current user (if session user exists)
    let lastVisitedByUser = null;
    if (viewer.kind === 'user') {
      const sessionUser = viewer.user;
      const userAccess = await prisma.roomAccess.findFirst({
        where: {
          roomId: id,
          OR: [
            { userId: sessionUser.id },
            { userUuid: sessionUser.uuid },
          ],
        },
        orderBy: { accessedAt: 'desc' },
      });
      if (userAccess) {
        lastVisitedByUser = {
          accessedAt: userAccess.accessedAt,
          userId: userAccess.userId,
          userUuid: userAccess.userUuid,
        };
      }
    }
    
    // Per-visitor detail depends on the viewer: privileged viewers see
    // everything, managers of this scope see who visited (without email or
    // IP address), everyone else only when and where visits happened.
    const detail = await accessDetailFor(viewer, { roomId: id });
    
    // Get last visited overall (most recent access by anyone)
    const lastVisitedOverall = await prisma.roomAccess.findFirst({
      where: { roomId: id },
      orderBy: { accessedAt: 'desc' },
      select: {
        accessedAt: true,
        userId: true,
        userUuid: true,
        userName: true,
        userEmail: true,
      },
    });
    
    return NextResponse.json({
      totalAccesses,
      uniqueUsers,
      uniqueIPs: uniqueIps.length,
      peakTimes,
      lastVisitedByUser,
      // Whether the latest visitor is the viewer, decided by identity here, before redaction hides who it was.
      youWereLast: viewerWasLast(viewer, lastVisitedOverall),
      lastVisitedOverall: lastVisitedOverall ? redactAccess({
        accessedAt: lastVisitedOverall.accessedAt,
        userId: lastVisitedOverall.userId,
        userUuid: lastVisitedOverall.userUuid,
        userName: lastVisitedOverall.userName,
        userEmail: lastVisitedOverall.userEmail,
      }, detailForRecord(viewer, lastVisitedOverall, detail)) : null,
      recentActivity: await withWokas(recentActivity.map(access => redactAccess({
        id: access.id,
        accessedAt: access.accessedAt,
        userId: access.userId,
        userName: access.userName,
        userEmail: access.userEmail,
        userUuid: access.userUuid,
        ipAddress: access.ipAddress,
        isGuest: access.isGuest,
        textureIds: access.textureIds,
        isAuthenticated: access.isAuthenticated,
        hasMembership: access.hasMembership,
        membershipTags: access.membershipTags,
        playUri: access.playUri,
      }, detailForRecord(viewer, access, detail))), await viewerWorldId(request, viewer).catch(() => undefined)),
      pagination: {
        page,
        limit,
        total: totalRecentActivity,
        totalPages: Math.ceil(totalRecentActivity / limit),
      },
    });
  } catch (error) {
    console.error('Error fetching room analytics:', error);
    return NextResponse.json(
      { error: 'Failed to fetch room analytics' },
      { status: 500 }
    );
  }
}

