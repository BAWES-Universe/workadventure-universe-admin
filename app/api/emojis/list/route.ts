import { NextRequest, NextResponse } from 'next/server';
import { emojiFailed, fromGame, gameAsksSchema, gameUserId, universeOfRoom } from '@/lib/emoji-http';
import { listEmojis, memberUniverses } from '@/lib/emoji-service';

export const runtime = 'nodejs';

/**
 * POST /api/emojis/list
 * The emojis of the room's universe, for everyone in the game, guests included.
 *
 * Auth: ADMIN_API_TOKEN (the game's server). Body: { roomUrl, person: { signedIn, identifier?, name? } }
 * Response: { universeId, universeName, emojis: [{ id, name, url, animated, addedByName, createdAt, canRemove }], canAdd, limits,
 *             memberOf: [{ id, name }] } (the universes the person is a member of now; none for a guest)
 */
export async function POST(request: NextRequest) {
  if (!fromGame(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  try {
    const { roomUrl, person } = gameAsksSchema.parse(await request.json());
    const universe = await universeOfRoom(roomUrl);
    const userId = await gameUserId(person);
    const [list, memberOf] = await Promise.all([listEmojis(universe.id, userId), memberUniverses(userId)]);
    return NextResponse.json({ ...list, universeId: universe.id, universeName: universe.name, memberOf });
  } catch (error) {
    return emojiFailed(error, 'list the emojis');
  }
}
