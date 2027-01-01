import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { AlreadyAnswered, MESSAGE_MOST, answerAssistance } from '@/lib/assistance';

export const runtime = 'nodejs';

const schema = z.object({ request: z.string().min(1).max(64), seen: z.string().max(40).nullable(), text: z.string().max(4000) }).strict();

/** POST /api/admin/people/:id/answer `{ request, seen, text }` - answers their "Request assistance"; their Brick says it to them. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  const { id } = await params;
  const body = schema.safeParse(await request.json().catch(() => null));
  if (!body.success || !body.data.text.trim() || body.data.text.trim().length > MESSAGE_MOST) return NextResponse.json({ error: `Write an answer of up to ${MESSAGE_MOST} characters` }, { status: 400 });
  try {
    const sent = await answerAssistance(id, body.data.request, body.data.text, body.data.seen, user.id);
    return sent ? NextResponse.json({ sent: true }) : NextResponse.json({ error: 'That request was not found' }, { status: 404 });
  } catch (error) {
    if (error instanceof AlreadyAnswered) return NextResponse.json({ error: error.message }, { status: 409 });
    console.error('[People] Could not answer:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
