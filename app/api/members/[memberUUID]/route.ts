import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { parsePlayUri } from '@/lib/utils';
import { wokaTexturesForMany } from '@/lib/woka-avatar';
import type { MemberData } from '@/types/workadventure';
import { reportFailure } from '@/lib/report-failure';

async function wokaFor(userId: string, playUri: string | null): Promise<{ id: string; url: string }[]> {
  try {
    let worldId: string | undefined;
    if (playUri) {
      const { universe, world } = parsePlayUri(playUri);
      const found = await prisma.world.findFirst({ where: { slug: world, universe: { slug: universe } }, select: { id: true } });
      worldId = found?.id;
    }
    return (await wokaTexturesForMany([userId], worldId)).get(userId) ?? [];
  } catch {
    // Never fails the member: without a Woka the game draws its default one.
    return [];
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ memberUUID: string }> }
) {
  try {
    requireAuth(request);
    
    const { memberUUID: memberUUIDRaw } = await params;
    // Decode URL-encoded characters (e.g., %40 for @)
    const memberUUID = decodeURIComponent(memberUUIDRaw);
    
    // Find user
    const user = await prisma.user.findFirst({
      where: {
        OR: [
          { uuid: memberUUID },
          { email: memberUUID },
        ],
      },
    });
    
    if (!user) {
      return NextResponse.json(
        { error: 'Member not found' },
        { status: 404 }
      );
    }
    
    // With the room asked about (playUri), the member's Woka in that world comes too, so the game can show it.
    const characterTextures = await wokaFor(user.id, new URL(request.url).searchParams.get('playUri'));

    // Return format expected by WorkAdventure: id (not uuid), and chatID
    // Tags are only in /api/room/access, not in /api/members/{uuid}
    // Never an email address: the game needs only the name
    const memberData: Omit<MemberData, 'name' | 'email'> & { name?: string } = {
      id: user.uuid, // WorkAdventure expects 'id' not 'uuid'
      name: user.name || undefined,
      visitCardUrl: null,
      chatID: user.matrixChatId || null, // Matrix chat ID (capital ID)
      characterTextures,
    };
    
    return NextResponse.json(memberData);
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      );
    }
    
    console.error('Error in /api/members/[memberUUID]:', error);
    reportFailure('api/members/[memberUUID]', 'Error in /api/members/[memberUUID]', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

