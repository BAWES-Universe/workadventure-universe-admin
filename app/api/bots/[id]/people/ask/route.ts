import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { prisma } from '@/lib/db';
import { requireServiceToken } from '@/lib/service-tokens';
import { findUserByIdentifier } from '@/lib/user-identifier';
import { FriendsError, applyFriendAction, cleanReason, findAccount, requireAccount } from '@/lib/friends';
import { readJsonObject, stringField } from '@/lib/friends-http';
import { tellGameFriendsChanged } from '@/lib/friends-game';

export const runtime = 'nodejs';

/**
 * POST /api/bots/:id/people/ask { userId, targetUuid, reason }
 *   { relationship }  sends `userId`'s friend request to `targetUuid` with their words ("Ask to meet"). The bot server
 *   calls it only after that person tapped Send on the card that showed exactly these words.
 *
 * A block in either direction is `cannot_ask`, the same as anyone who cannot be asked, so nobody learns of it here.
 *
 * Auth: service token only.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    const body = await readJsonObject(request);
    const userId = stringField(body.userId);
    const targetUuid = stringField(body.targetUuid);
    if (!userId || !targetUuid) throw new FriendsError('userId and targetUuid are required', 400);
    const reason = cleanReason(body.reason);
    if (!reason) throw new FriendsError('invalid_reason', 400);
    const bot = await prisma.bot.findUnique({ where: { id }, select: { id: true } });
    if (!bot) return NextResponse.json({ error: 'Brick not found' }, { status: 404 });
    const user = await findUserByIdentifier(userId);
    const me = await requireAccount(user?.uuid);
    const target = await findAccount(targetUuid);
    if (!target) throw new FriendsError('cannot_ask', 403);
    const relationship = await applyFriendAction(me, target, 'request', reason);
    // The game did not send this itself, so it is told: both lists are drawn again for whoever is online
    void tellGameFriendsChanged([me.uuid, target.uuid]);
    return NextResponse.json({ relationship });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Unauthorized')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (error instanceof FriendsError) {
      return NextResponse.json({ error: error.code === 'blocked' ? 'cannot_ask' : error.code }, { status: error.status });
    }
    Sentry.captureException(error);
    console.error('Error in /api/bots/[id]/people/ask:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
