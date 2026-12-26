import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { prisma } from '@/lib/db';
import { requireAuth } from '@/lib/auth';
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
 * It only ever sends a request: if they are friends already (`already_friends`) or the other one asked first
 * (`they_asked_first`), nothing is changed, so the words are never dropped and nothing is accepted from here.
 *
 * Their choice of who may send requests is `cannot_ask`, the same as anyone who cannot be asked, and so is your own
 * block. Their block is never told: the request reads as sent and is held (see `lib/friends.ts`).
 *
 * Auth: ADMIN_API_TOKEN, the same credential as the game's friend actions (POST /api/friends/action). Sending as a
 * player is that authority, so the narrower bot service token, which other services also hold, is not enough.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireAuth(request);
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
      // Which of these it was is theirs: the asker only learns they cannot be asked
      const theirs = ['blocked', 'not_accepting_requests', 'no_shared_world'].includes(error.code);
      return NextResponse.json({ error: theirs ? 'cannot_ask' : error.code }, { status: error.status });
    }
    Sentry.captureException(error);
    console.error('Error in /api/bots/[id]/people/ask:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
