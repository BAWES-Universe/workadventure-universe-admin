import { NextRequest, NextResponse } from 'next/server';
import { emojiFailed, fromGame, gameAsksSchema, gameUserId, universeOfRoom } from '@/lib/emoji-http';
import { listEmojis } from '@/lib/emoji-service';

export const runtime = 'nodejs';

/**
 * POST /api/emojis/list
 * The emojis of the room's universe, for everyone in the game, guests included.
 *
 * Auth: ADMIN_API_TOKEN (the game's server). Body: { roomUrl, person: { signedIn, identifier?, name? } }
 * Response: { universeId, universeName, emojis: [{ id, name, url, animated, addedByName, createdAt, canRemove }], canAdd, limits }
 */
export async function POST(request: NextRequest) {
  if (!fromGame(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  try {
    const { roomUrl, person } = gameAsksSchema.parse(await request.json());
    const universe = await universeOfRoom(roomUrl);
    return NextResponse.json({ ...(await listEmojis(universe.id, await gameUserId(person))), universeId: universe.id, universeName: universe.name });
  } catch (error) {
    return emojiFailed(error, 'list the emojis');
  }
}
