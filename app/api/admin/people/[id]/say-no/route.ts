import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { sayNo } from '@/lib/people-overview';

export const runtime = 'nodejs';

/** POST /api/admin/people/:id/say-no `{ ask }` - closes that one ask of theirs, giving nothing; their Brick tells them. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  const { id } = await params;
  const body = (await request.json().catch(() => null)) as { ask?: unknown } | null;
  if (typeof body?.ask !== 'string' || !body.ask) return NextResponse.json({ error: 'ask is required' }, { status: 400 });
  try {
    return NextResponse.json({ answered: await sayNo(id, body.ask) });
  } catch (error) {
    console.error('[People] Could not say no:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
