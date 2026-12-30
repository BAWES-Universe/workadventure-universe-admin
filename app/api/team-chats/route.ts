import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { requireServiceToken } from '@/lib/service-tokens';
import { teamRooms } from '@/lib/brick-team-room';

export const runtime = 'nodejs';

/**
 * GET /api/team-chats[?roomId=...]
 * Every Brick's team chat, or the one this room is (an empty list when it is none). The bot server asks, to know a team room
 * from any other room a Brick is in.
 *
 * Auth: service token only.
 */
export async function GET(request: NextRequest) {
  try {
    requireServiceToken(request);
    return NextResponse.json({ chats: await teamRooms(request.nextUrl.searchParams.get('roomId')) });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    Sentry.captureException(error, { tags: { area: 'brick-people' } });
    console.error('[Bricks] Listing team chats failed:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
