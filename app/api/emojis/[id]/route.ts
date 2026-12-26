import { NextRequest, NextResponse } from 'next/server';
import { emojiFailed, fromGame, gameAsksSchema, gameUserId, universeOfRoom } from '@/lib/emoji-http';
import { EmojiError, removeEmoji } from '@/lib/emoji-service';

export const runtime = 'nodejs';

/**
 * DELETE /api/emojis/[id]
 * Remove an emoji: the person who added it, or an admin of the universe.
 *
 * Auth: ADMIN_API_TOKEN (the game's server). Body: { roomUrl, person }
 */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!fromGame(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  try {
    const { id } = await params;
    const { roomUrl, person } = gameAsksSchema.parse(await request.json());
    const { id: universeId } = await universeOfRoom(roomUrl);
    const userId = await gameUserId(person);
    if (!userId) throw new EmojiError('forbidden', 403, 'Sign in to remove emojis.');
    await removeEmoji({ universeId, emojiId: id, userId });
    return NextResponse.json({ success: true });
  } catch (error) {
    return emojiFailed(error, 'remove the emoji');
  }
}
