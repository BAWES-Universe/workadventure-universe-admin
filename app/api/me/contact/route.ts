import { NextRequest } from 'next/server';
import { chatRequestsPreflight, chatRequestsRoute } from '@/lib/chat-requests-http';
import { whoMayWrite } from '@/lib/contact';
import { FriendsError } from '@/lib/friends';

export const runtime = 'nodejs';

const METHODS = 'POST, OPTIONS';
const answer = chatRequestsRoute(METHODS);

/** The most chat addresses asked about at once. */
const MAX_CHAT_IDS = 100;

export const OPTIONS = async (request: NextRequest) => chatRequestsPreflight(request, METHODS);

/**
 * POST /api/me/contact { chatIds } - who of these people may write to you without asking first, and whom you blocked:
 * `{ reachable, blocked }`, chat addresses out of the ones asked about. The game opens the chat of the
 * first kind by itself, and puts the invitation of the second away.
 */
export const POST = (request: NextRequest) =>
  answer(request, async (me) => {
    const body = (await request.json().catch(() => null)) as { chatIds?: unknown } | null;
    const chatIds = body?.chatIds;
    if (!Array.isArray(chatIds) || chatIds.length > MAX_CHAT_IDS || !chatIds.every((id): id is string => typeof id === 'string')) {
      throw new FriendsError('chat_ids_required', 400);
    }
    return whoMayWrite(me.id, chatIds);
  });
