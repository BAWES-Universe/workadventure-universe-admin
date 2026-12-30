import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { prisma } from '@/lib/db';
import { requireAuth } from '@/lib/auth';
import { findUserByIdentifier } from '@/lib/user-identifier';
import { FriendsError } from '@/lib/friends';
import { lookUpPeople } from '@/lib/brick-people';

export const runtime = 'nodejs';

/**
 * GET /api/bots/:id/people?userId=...&q=...[&uuid=...]
 *   { people, more }  who the person the Brick is talking to can find by that name, each with what their own profile
 *   shows that person. `userId` is the asker's game uuid or email; `uuid` narrows to the one
 *   already picked. An empty list is the one answer for someone private,
 *   blocked or not in Universe. Guests get 403 `sign_in_required`.
 *
 * Auth: ADMIN_API_TOKEN, as for the game's friend routes. It names a player and reads as them, so the narrower bot
 * service token, which other services also hold, is not enough.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireAuth(request);
    const { id } = await params;
    const userId = request.nextUrl.searchParams.get('userId')?.trim();
    if (!userId) return NextResponse.json({ error: 'userId is required' }, { status: 400 });
    const bot = await prisma.bot.findUnique({ where: { id }, select: { id: true } });
    if (!bot) return NextResponse.json({ error: 'Brick not found' }, { status: 404 });
    const user = await findUserByIdentifier(userId);
    if (!user || user.isGuest) return NextResponse.json({ error: 'sign_in_required' }, { status: 403 });
    const found = await lookUpPeople(
      { id: user.id, uuid: user.uuid, name: user.name, matrixChatId: user.matrixChatId },
      request.nextUrl.searchParams.get('q') ?? '',
      request.nextUrl.searchParams.get('uuid')?.trim() || undefined,
    );
    return NextResponse.json(found, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Unauthorized')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (error instanceof FriendsError) return NextResponse.json({ error: error.code }, { status: error.status });
    Sentry.captureException(error);
    console.error('Error in /api/bots/[id]/people:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
