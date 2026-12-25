import { NextRequest } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { meOriginAllowed, meRespond } from '@/lib/me-route';
import { myGlance } from '@/lib/my-glance';

export const runtime = 'nodejs';

const respond = (request: NextRequest, body: unknown, status = 200) => meRespond(request, body, status, 'GET, OPTIONS');

export async function OPTIONS(request: NextRequest) {
  return respond(request, {}, request.headers.get('origin') && meOriginAllowed(request) ? 204 : 403);
}

/**
 * GET /api/me/glance - how the caller's own things stand, for the game's You: worlds visited, Apps connected and signed out,
 * AI keys saved and stopped, and who sees which room they are in. Numbers only, and only theirs.
 */
export async function GET(request: NextRequest) {
  if (!meOriginAllowed(request)) return respond(request, { error: 'Origin not allowed' }, 403);
  try {
    const user = await getSessionUser(request);
    if (!user) return respond(request, { error: 'Unauthorized' }, 401);
    return respond(request, await myGlance(user.id));
  } catch (error) {
    console.error('[Glance] Could not count:', error);
    return respond(request, { error: 'Internal server error' }, 500);
  }
}
