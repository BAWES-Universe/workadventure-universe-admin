import { NextRequest } from 'next/server';
import { answerChatRequest, CHAT_REQUEST_ANSWERS, type ChatRequestAnswer } from '@/lib/chat-requests';
import { chatRequestsPreflight, chatRequestsRoute } from '@/lib/chat-requests-http';
import { FriendsError } from '@/lib/friends';

export const runtime = 'nodejs';

const METHODS = 'POST, OPTIONS';
const answer = chatRequestsRoute(METHODS);

export const OPTIONS = async (request: NextRequest) => chatRequestsPreflight(request, METHODS);

/**
 * POST /api/me/requests/[id] { answer } - for who got the message: `accept` (`{ chatId }`) or `ignore`. For who sent it:
 * `takeBack`, and once it is accepted `deliver` (`{ chatId, text }`, to one device at a time), then `delivered`, or
 * `release` when it could not be sent. Anyone else's id answers like one that does not exist.
 */
export const POST = (request: NextRequest, { params }: { params: Promise<{ id: string }> }) =>
  answer(request, async (me) => {
    const body = (await request.json().catch(() => null)) as { answer?: unknown } | null;
    if (!CHAT_REQUEST_ANSWERS.includes(body?.answer as ChatRequestAnswer)) throw new FriendsError('answer_required', 400);
    return answerChatRequest(me, (await params).id, body?.answer as ChatRequestAnswer);
  });
