import { NextRequest, NextResponse } from 'next/server';
import { emojiFailed, fromGame, gameAsksSchema, gameUserId } from '@/lib/emoji-http';
import { listEmojis } from '@/lib/emoji-service';

export const runtime = 'nodejs';

/**
 * POST /api/emojis/list
 * A universe's emojis, for everyone in the game, guests included.
 *
 * Auth: ADMIN_API_TOKEN (the game's server). Body: { universeId, person: { signedIn, identifier?, name? } }
 * Response: { emojis: [{ id, name, url, animated, addedByName, createdAt, canRemove }], canAdd, limits }
 */
export async function POST(request: NextRequest) {
  if (!fromGame(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  try {
    const { universeId, person } = gameAsksSchema.parse(await request.json());
    return NextResponse.json(await listEmojis(universeId, await gameUserId(person)));
  } catch (error) {
    return emojiFailed(error, 'list the emojis');
  }
}
