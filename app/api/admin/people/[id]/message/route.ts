import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { MESSAGE_MOST, messageAboutAsk } from '@/lib/assistance';

export const runtime = 'nodejs';

const schema = z.object({ ask: z.string().min(1).max(64), text: z.string().max(4000) }).strict();

/** POST /api/admin/people/:id/message `{ ask, text }` - writes to someone about their ask for more, which stays waiting. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  const { id } = await params;
  const body = schema.safeParse(await request.json().catch(() => null));
  if (!body.success || !body.data.text.trim() || body.data.text.trim().length > MESSAGE_MOST) return NextResponse.json({ error: `Write a message of up to ${MESSAGE_MOST} characters` }, { status: 400 });
  try {
    const sent = await messageAboutAsk(id, body.data.ask, body.data.text, user.id);
    return sent ? NextResponse.json({ sent: true }) : NextResponse.json({ error: 'That ask was answered already' }, { status: 409 });
  } catch (error) {
    console.error('[People] Could not send a message:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
