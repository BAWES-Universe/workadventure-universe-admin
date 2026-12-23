import { NextRequest } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { meOriginAllowed, meRespond } from '@/lib/me-route';
import { myPlaces, placeAt, placesOfUniverse, searchPlaces } from '@/lib/my-places';

export const runtime = 'nodejs';

/** The longest search answered; more is cut off. */
const MAX_QUERY_LENGTH = 100;

const respond = (request: NextRequest, body: unknown, status = 200) => meRespond(request, body, status, 'GET, OPTIONS');

export async function OPTIONS(request: NextRequest) {
  return respond(request, {}, request.headers.get('origin') && meOriginAllowed(request) ? 204 : 403);
}

/**
 * GET /api/me/places - your places, for the game's Space tab: `{ universes, starred, recent, yours, staff }`.
 * `?room=/@/universe/world/room`: that one room, `{ room }`, null when there is none you may see.
 * `?universe=<id>`: one universe's rooms by world, `{ universe, worlds }`; 404 when there is none you may see.
 * `?q=<text>`: universes, rooms and people by name, `{ universes, rooms, people }`.
 * Only places you could enter, whichever is asked.
 */
export async function GET(request: NextRequest) {
  if (!meOriginAllowed(request)) return respond(request, { error: 'Origin not allowed' }, 403);
  try {
    const user = await getSessionUser(request);
    if (!user) return respond(request, { error: 'Unauthorized' }, 401);
    const { searchParams } = new URL(request.url);
    const universeId = searchParams.get('universe');
    if (universeId !== null) {
      const places = await placesOfUniverse(user, universeId);
      return places ? respond(request, places) : respond(request, { error: 'Universe not found' }, 404);
    }
    const playPath = searchParams.get('room');
    if (playPath !== null) return respond(request, { room: await placeAt(user, playPath) });
    const query = searchParams.get('q');
    if (query !== null) return respond(request, await searchPlaces(user, query.slice(0, MAX_QUERY_LENGTH)));
    return respond(request, await myPlaces(user));
  } catch (error) {
    console.error('[Places] Could not list the places:', error);
    return respond(request, { error: 'Internal server error' }, 500);
  }
}
