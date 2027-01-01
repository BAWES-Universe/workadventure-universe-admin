import { NextRequest, NextResponse } from 'next/server';
import { emojiFailed, readEmojiForm } from '@/lib/emoji-http';
import { takeAdd } from '@/lib/emoji-rate';
import { addEmoji, listEmojis } from '@/lib/emoji-service';
import { isSuperAdmin } from '@/lib/super-admin';
import { universeContext } from '@/lib/universe-route';

export const runtime = 'nodejs';

// GET /api/admin/universes/[id]/emojis - The universe's emojis, and what the person asking may do with them
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const context = await universeContext(request, id);
    if (!context.ok) return context.response;
    const list = await listEmojis(id, context.user.id, undefined, { superAdmin: isSuperAdmin(context.user.email) });
    return NextResponse.json({
      ...list,
      universeName: context.universe.name,
      // The limits are one setting for every universe
      canSetLimits: isSuperAdmin(context.user.email),
    });
  } catch (error) {
    return emojiFailed(error, 'list the emojis');
  }
}

// POST /api/admin/universes/[id]/emojis - Add one: form fields `name` and `picture`
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const context = await universeContext(request, id);
    if (!context.ok) return context.response;
    if (!takeAdd(context.user.id)) {
      return NextResponse.json({ error: 'too_many', message: 'That is a lot of emojis at once. Try again in a minute.' }, { status: 429 });
    }
    const { fields, picture } = await readEmojiForm(request);
    const name = String(fields.get('name') ?? '');
    return NextResponse.json(await addEmoji({ universeId: id, userId: context.user.id, name, picture }), { status: 201 });
  } catch (error) {
    return emojiFailed(error, 'add the emoji');
  }
}
