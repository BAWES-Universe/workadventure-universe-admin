import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { hiddenSystemOwnerId, notSystemWorld } from '@/lib/system-user';
import { reportFailure } from '@/lib/report-failure';

// GET /api/admin/worlds/managed
// Get all worlds the current user can manage (universe owner or world admin)
export async function GET(request: NextRequest) {
  try {
    const sessionUser = await getSessionUser(request);
    if (!sessionUser) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Get all worlds where user is universe owner or world admin, never System's once they are hidden
    const hidden = await hiddenSystemOwnerId();
    const worlds = await prisma.world.findMany({
      where: {
        ...notSystemWorld(hidden),
        OR: [
          {
            universe: {
              ownerId: sessionUser.id,
            },
          },
          {
            members: {
              some: {
                userId: sessionUser.id,
                tags: { has: 'admin' },
              },
            },
          },
        ],
      },
      include: {
        universe: {
          select: {
            id: true,
            name: true,
            slug: true,
          },
        },
      },
      orderBy: {
        name: 'asc',
      },
    });

    return NextResponse.json({ worlds });
  } catch (error) {
    console.error('Error fetching managed worlds:', error);
    reportFailure('api/admin/worlds/managed', 'Error fetching managed worlds', error);
    return NextResponse.json(
      { error: 'Failed to fetch worlds' },
      { status: 500 }
    );
  }
}

