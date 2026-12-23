import { NextRequest } from 'next/server';
import { askToChat, listChatRequests } from '@/lib/chat-requests';
import { chatRequestsPreflight, chatRequestsRoute } from '@/lib/chat-requests-http';
import { FriendsError } from '@/lib/friends';

export const runtime = 'nodejs';

const METHODS = 'GET, POST, OPTIONS';
const answer = chatRequestsRoute(METHODS);

export const OPTIONS = async (request: NextRequest) => chatRequestsPreflight(request, METHODS);

/**
 * GET /api/me/requests - messages that ask to chat: `{ incoming, asked, accepted, longest }`. `incoming` wait for your
 * answer, `asked` are yours that have none yet, `accepted` are yours that one of your devices still has to put in the chat,
 * and `longest` is how many characters a first message can have.
 */
export const GET = (request: NextRequest) => answer(request, listChatRequests);

/**
 * POST /api/me/requests { to: <account uuid>, text } - the one message you may send to someone you can't write to yet.
 * A refusal says why in `code`: no_links, text_too_long, not_accepting_requests, too_many_open_requests, already_asked, asked_you, reachable, blocked.
 */
export const POST = (request: NextRequest) =>
  answer(request, async (me) => {
    const body = (await request.json().catch(() => null)) as { to?: unknown; text?: unknown } | null;
    if (typeof body?.to !== 'string' || typeof body.text !== 'string') throw new FriendsError('to_and_text_required', 400);
    return askToChat(me, body.to, body.text);
  });
