import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { emojiLimitsSchema } from '@/lib/emoji';
import { emojiFailed } from '@/lib/emoji-http';
import { setEmojiLimits } from '@/lib/emoji-service';
import { isSuperAdmin } from '@/lib/super-admin';

// PUT /api/admin/emoji-limits - The limits every universe's emojis keep to (super admins only)
export async function PUT(request: NextRequest) {
  try {
    const user = await getSessionUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (!isSuperAdmin(user.email)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    const limits = emojiLimitsSchema.parse(await request.json());
    return NextResponse.json({ limits: await setEmojiLimits(limits, user.id) });
  } catch (error) {
    return emojiFailed(error, 'save the limits');
  }
}
