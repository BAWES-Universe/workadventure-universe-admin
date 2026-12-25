import { NextRequest } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { meOriginAllowed, meRespond } from '@/lib/me-route';
import { starUniverse } from '@/lib/my-places';

export const runtime = 'nodejs';

type Context = { params: Promise<{ universeId: string }> };

const respond = (request: NextRequest, body: unknown, status = 200) => meRespond(request, body, status, 'PUT, DELETE, OPTIONS');

export async function OPTIONS(request: NextRequest) {
  return respond(request, {}, request.headers.get('origin') && meOriginAllowed(request) ? 204 : 403);
}

async function set(request: NextRequest, { params }: Context, starred: boolean) {
  if (!meOriginAllowed(request)) return respond(request, { error: 'Origin not allowed' }, 403);
  try {
    const user = await getSessionUser(request);
    if (!user) return respond(request, { error: 'Unauthorized' }, 401);
    const answer = await starUniverse(user, (await params).universeId, starred);
    return answer ? respond(request, answer) : respond(request, { error: 'Universe not found' }, 404);
  } catch (error) {
    console.error('[Places] Could not change a star:', error);
    return respond(request, { error: 'Internal server error' }, 500);
  }
}

/** PUT /api/me/universes/<id>/star - stars the universe for you: `{ starred }`. Again changes nothing. */
export const PUT = (request: NextRequest, context: Context) => set(request, context, true);

/** DELETE /api/me/universes/<id>/star - takes your star back. */
export const DELETE = (request: NextRequest, context: Context) => set(request, context, false);
