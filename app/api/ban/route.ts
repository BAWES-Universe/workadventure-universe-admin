import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, getClientIp } from '@/lib/auth';
import { parsePlayUri } from '@/lib/utils';
import { prisma } from '@/lib/db';
import type { AdminBannedData } from '@/types/workadventure';
import { bansCoveringWorld, mayBan } from '@/lib/moderation';
import { isSuperAdmin } from '@/lib/super-admin';

/** The universe and world a room address names, or null when it isn't a room address (answered with a 400). */
function worldOf(address: string): { universe: string; world: string } | null {
  try {
    const { universe, world } = parsePlayUri(address);
    return { universe, world };
  } catch {
    return null;
  }
}

export async function GET(request: NextRequest) {
  try {
    requireAuth(request);
    
    const { searchParams } = new URL(request.url);
    const token = searchParams.get('token'); // userIdentifier
    const ipAddress = searchParams.get('ipAddress') || getClientIp(request);
    const roomUrl = searchParams.get('roomUrl');
    
    if (!token || !roomUrl) {
      return NextResponse.json(
        { error: 'token and roomUrl are required' },
        { status: 400 }
      );
    }
    
    const address = worldOf(roomUrl);
    if (!address) {
      return NextResponse.json({ error: 'roomUrl is not a room address' }, { status: 400 });
    }
    const { universe, world } = address;
    
    // Find user
    const user = await prisma.user.findFirst({
      where: {
        OR: [
          { uuid: token },
          { email: token },
        ],
      },
    });
    
    // Find world
    const worldData = await prisma.world.findFirst({
      where: {
        slug: world,
        universe: {
          slug: universe,
        },
      },
    });
    
    // A ban from this world, its universe, or everywhere, for this player or their address
    const ban = worldData
      ? await prisma.ban.findFirst({
          where: {
            AND: [
              bansCoveringWorld(worldData),
              { OR: [...(user ? [{ userId: user.id }] : []), { ipAddress }] },
            ],
          },
        })
      : null;
    
    const response: AdminBannedData = {
      is_banned: !!ban,
      message: ban?.reason || '',
    };
    
    return NextResponse.json(response);
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      );
    }
    
    console.error('Error in /api/ban GET:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    requireAuth(request);
    
    const body = await request.json();
    const { uuidToBan, playUri, byUserUuid } = body;
    
    if (!uuidToBan || !playUri) {
      return NextResponse.json(
        { error: 'uuidToBan and playUri are required' },
        { status: 400 }
      );
    }
    
    const address = worldOf(playUri);
    if (!address) {
      return NextResponse.json({ error: 'playUri is not a room address' }, { status: 400 });
    }
    const { universe, world } = address;
    
    // Find user to ban
    const userToBan = await prisma.user.findFirst({
      where: {
        OR: [
          { uuid: uuidToBan },
          { email: uuidToBan },
        ],
      },
    });
    
    if (!userToBan) {
      return NextResponse.json(
        { error: 'User not found' },
        { status: 404 }
      );
    }
    
    // Find world
    const worldData = await prisma.world.findFirst({
      where: {
        slug: world,
        universe: {
          slug: universe,
        },
      },
    });
    
    // Without its world a ban would cover everywhere, so there is nothing to ban from
    if (!worldData) {
      return NextResponse.json(
        { error: 'World not found' },
        { status: 404 }
      );
    }
    
    // Find banning user
    let bannedBy = null;
    if (byUserUuid) {
      bannedBy = await prisma.user.findFirst({
        where: {
          OR: [
            { uuid: byUserUuid },
            { email: byUserUuid },
          ],
        },
      });
    }
    
    // Somebody with a role is banned only from above it (the game checks only that the banner may ban at all)
    if (!(bannedBy && isSuperAdmin(bannedBy.email)) && !(await mayBan(worldData.universeId, bannedBy?.id ?? null, userToBan.id))) {
      return NextResponse.json({ error: 'You can only ban people whose role is below yours' }, { status: 403 });
    }

    // Create ban
    await prisma.ban.create({
      data: {
        userId: userToBan.id,
        // This world only: its universe's other worlds stay open
        worldId: worldData.id,
        // The banned player sees the reason; the game's own message only names the admin's id
        reason: null,
        bannedById: bannedBy?.id,
        isActive: true,
      },
    });
    
    return NextResponse.json(true);
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      );
    }
    
    console.error('Error in /api/ban POST:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

