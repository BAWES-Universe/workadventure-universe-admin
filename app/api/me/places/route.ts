import { NextRequest } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { meOriginAllowed, meRespond } from '@/lib/me-route';
import { myPlaces, placeAt, placesOfUniverse, searchPlaces } from '@/lib/my-places';
import { type OpenKind, openPlaces, openPlacesAtAGlance, type OpenSort } from '@/lib/open-places';

export const runtime = 'nodejs';

/** The longest search answered; more is cut off. */
const MAX_QUERY_LENGTH = 100;

const KINDS: OpenKind[] = ['rooms', 'worlds', 'universes'];
const SORTS: OpenSort[] = ['popular', 'new', 'live'];

const respond = (request: NextRequest, body: unknown, status = 200) => meRespond(request, body, status, 'GET, OPTIONS');

export async function OPTIONS(request: NextRequest) {
  return respond(request, {}, request.headers.get('origin') && meOriginAllowed(request) ? 204 : 403);
}

/**
 * GET /api/me/places - your places, for the game's Space tab: `{ universes, starred, recent, yours, staff }`, and of the
 * places open to everyone the most visited rooms and how many there are: `{ popular, open }`.
 * `?open=rooms|worlds|universes&sort=popular|new|live&page=1`: the places open to everyone, `{ kind, total, places }`.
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
    const open = searchParams.get('open');
    if (open !== null) {
      const kind = KINDS.find((known) => known === open);
      if (!kind) return respond(request, { error: 'open must be rooms, worlds or universes' }, 400);
      const sort = SORTS.find((known) => known === searchParams.get('sort')) ?? 'popular';
      const page = Math.max(1, Math.floor(Number(searchParams.get('page')) || 1));
      return respond(request, await openPlaces(user, kind, sort, page));
    }
    const [mine, glance] = await Promise.all([myPlaces(user), openPlacesAtAGlance(user)]);
    return respond(request, { ...mine, ...glance });
  } catch (error) {
    console.error('[Places] Could not list the places:', error);
    return respond(request, { error: 'Internal server error' }, 500);
  }
}
