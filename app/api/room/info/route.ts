import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { universeColour } from '@/lib/universe-colour';
import { isRestricted } from '@/lib/room-visibility';
import { hasAdminToken } from '@/lib/access-scope';

/**
 * GET /api/room/info
 * 
 * Public rooms are named to anyone. A room that is not public (the room, its world or its universe is private)
 * is named only to a caller that holds ADMIN_API_TOKEN (`Authorization: Bearer ...`, the game's servers); everyone
 * else gets the same 404 as for a room that does not exist.
 *
 * Query Parameters:
 * - slug (required): Format "universe/world/room"
 * 
 * Response:
 * {
 *   "roomName": "Lobby",
 *   "worldName": "Office Building",
 *   "universeName": "My Company",
 *   "universeColour": "#8b5cf6"
 * }
 *
 * universeColour is the universe's own shade, the same one Orbit paints its planet with.
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const slug = searchParams.get('slug');
    
    if (!slug) {
      return NextResponse.json(
        { error: 'slug parameter is required' },
        { status: 400 }
      );
    }
    
    // Parse slug: "universe/world/room"
    const slugParts = slug.split('/').filter(Boolean);
    
    if (slugParts.length !== 3) {
      return NextResponse.json(
        { error: 'Invalid slug format. Expected: universe/world/room' },
        { status: 400 }
      );
    }
    
    const [universeSlug, worldSlug, roomSlug] = slugParts;
    
    // Query database for room with world and universe
    const roomData = await prisma.room.findFirst({
      where: {
        slug: roomSlug,
        world: {
          slug: worldSlug,
          universe: {
            slug: universeSlug,
          },
        },
      },
      select: {
        name: true,
        isPublic: true,
        enterRoleIds: true,
        world: {
          select: {
            name: true,
            isPublic: true,
            universe: {
              select: {
                id: true,
                name: true,
                isPublic: true,
              },
            },
          },
        },
      },
    });
    
    const isPublic =
      !!roomData && roomData.isPublic && roomData.world.isPublic && roomData.world.universe.isPublic;
    // One answer for both, so asking does not tell a private room from a missing one
    if (!roomData || (!isPublic && !hasAdminToken(request))) {
      return NextResponse.json(
        { error: 'Room not found' },
        { status: 404 }
      );
    }
    
    // A room open to chosen roles only is not named even to the game, which posts these names where others read them.
    // `restricted` tells the caller to say nothing of who is in it either.
    const restricted = isRestricted(roomData);
    return NextResponse.json({
      ...(restricted ? { restricted: true } : {}),
      roomName: restricted ? 'Private room' : roomData.name,
      worldName: roomData.world.name,
      universeName: roomData.world.universe.name,
      universeColour: universeColour(roomData.world.universe.id),
    });
  } catch (error) {
    console.error('Error in /api/room/info:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

