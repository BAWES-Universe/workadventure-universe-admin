import { NextRequest, NextResponse } from 'next/server';
import { emojiFailed, fromGame, gameAddsSchema, gameUserId, readEmojiForm, universeOfRoom } from '@/lib/emoji-http';
import { addEmoji, EmojiError } from '@/lib/emoji-service';

export const runtime = 'nodejs';

/**
 * POST /api/emojis
 * Add an emoji to a universe.
 *
 * Auth: ADMIN_API_TOKEN (the game's server). multipart/form-data: `request` = JSON { roomUrl, person, name },
 * `picture` = the file. Response: the emoji. Errors: { error, message } with forbidden, bad_name, name_taken, full,
 * not_a_picture or too_big.
 */
export async function POST(request: NextRequest) {
  if (!fromGame(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  try {
    const { fields, picture } = await readEmojiForm(request);
    const { roomUrl, person, name } = gameAddsSchema.parse(JSON.parse(String(fields.get('request') ?? '')));
    const { id: universeId } = await universeOfRoom(roomUrl);
    const userId = await gameUserId(person);
    if (!userId) throw new EmojiError('forbidden', 403, 'Sign in to add emojis.');
    return NextResponse.json(await addEmoji({ universeId, userId, name, picture }), { status: 201 });
  } catch (error) {
    return emojiFailed(error, 'add the emoji');
  }
}
