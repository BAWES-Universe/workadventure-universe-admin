import { NextRequest } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { meOriginAllowed, meRespond } from '@/lib/me-route';
import { friendWentLive, inBackground } from '@/lib/push-friends';
import { parsePlayUri } from '@/lib/utils';

export const runtime = 'nodejs';

const respond = (request: NextRequest, body: unknown, status = 200) => meRespond(request, body, status, 'POST, OPTIONS');

export async function OPTIONS(request: NextRequest) {
  return respond(request, {}, request.headers.get('origin') && meOriginAllowed(request) ? 204 : 403);
}

/**
 * POST /api/me/push/live { playUri } - the game, when this person starts a Broadcast in that room, so friends who
 * switched on "A friend goes live" are told. Wait for queueing only. Delivery runs in the background.
 */
export async function POST(request: NextRequest) {
  if (!meOriginAllowed(request)) return respond(request, { error: 'Origin not allowed' }, 403);
  const user = await getSessionUser(request);
  if (!user) return respond(request, { error: 'Unauthorized' }, 401);

  let slugs: ReturnType<typeof parsePlayUri>;
  try {
    const { playUri } = (await request.json()) as { playUri?: unknown };
    if (typeof playUri !== 'string' || playUri.length > 2000) throw new Error('not a room link');
    slugs = parsePlayUri(playUri);
  } catch {
    return respond(request, { error: 'Expected { playUri } of a room' }, 400);
  }
  await inBackground(friendWentLive(user.id, slugs));
  return respond(request, { status: 'ok' });
}
