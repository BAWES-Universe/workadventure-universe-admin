import { NextRequest } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { getSessionUser } from '@/lib/auth-session';
import { meOriginAllowed, meRespond } from '@/lib/me-route';
import { allowRoomCardAsk, findRoomCard, parseRoomPath } from '@/lib/room-card';
import { getClientIp } from '@/lib/utils';

export const runtime = 'nodejs';

const respond = (request: NextRequest, body: unknown, status = 200) => meRespond(request, body, status, 'GET, OPTIONS');

export async function OPTIONS(request: NextRequest) {
  return respond(request, {}, request.headers.get('origin') && meOriginAllowed(request) ? 204 : 403);
}

/**
 * GET /api/room-card?path=/@/universe/world/room - the card of a room link, as the caller may see it. Asked by the game.
 *   { status: 'open', room, world, universe, pictureUrl, mapUrl }  they may enter it
 *   { status: 'unavailable' }  no such room, or they may not enter it (the two look the same)
 *   { status: 'sign_in' }      the same, asked without signing in
 * Without an Authorization header the caller is a guest, who is given public rooms only.
 */
export async function GET(request: NextRequest) {
  if (!meOriginAllowed(request)) return respond(request, { error: 'Origin not allowed' }, 403);
  // Before anything is read. With no address to count by, nobody is counted: one shared count could shut everybody out
  const address = getClientIp(request);
  if (address !== 'unknown' && !allowRoomCardAsk(address)) {
    const refused = respond(request, { error: 'Too many requests. Wait a minute and try again.' }, 429);
    refused.headers.set('Retry-After', '60');
    return refused;
  }
  try {
    const signedIn = request.headers.has('authorization');
    const user = signedIn ? await getSessionUser(request) : null;
    // A session that has run out is renewed by the game and asked again, never answered as a guest
    if (signedIn && !user) return respond(request, { error: 'Unauthorized' }, 401);

    const slugs = parseRoomPath(request.nextUrl.searchParams.get('path'));
    if (!slugs) return respond(request, { error: 'path must be /@/universe/world/room' }, 400);

    const card = await findRoomCard(slugs, user, address === 'unknown' ? null : address);
    if (card) return respond(request, { status: 'open', ...card });
    return respond(request, { status: user ? 'unavailable' : 'sign_in' });
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error in /api/room-card:', error);
    return respond(request, { error: 'Internal server error' }, 500);
  }
}
