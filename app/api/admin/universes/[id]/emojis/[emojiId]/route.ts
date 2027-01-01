import { NextRequest, NextResponse } from 'next/server';
import { emojiFailed } from '@/lib/emoji-http';
import { removeEmoji } from '@/lib/emoji-service';
import { isSuperAdmin } from '@/lib/super-admin';
import { universeContext } from '@/lib/universe-route';

// DELETE /api/admin/universes/[id]/emojis/[emojiId] - Remove one: whoever added it, or an admin
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string; emojiId: string }> }) {
  try {
    const { id, emojiId } = await params;
    const context = await universeContext(request, id);
    if (!context.ok) return context.response;
    await removeEmoji({ universeId: id, emojiId, userId: context.user.id, superAdmin: isSuperAdmin(context.user.email) });
    return NextResponse.json({ success: true });
  } catch (error) {
    return emojiFailed(error, 'remove the emoji');
  }
}
