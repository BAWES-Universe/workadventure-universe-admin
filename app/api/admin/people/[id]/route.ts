import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { personDetail } from '@/lib/people-overview';

export const runtime = 'nodejs';

/** GET /api/admin/people/:id - one person's stop, ask and how much of each limit is used. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  const { id } = await params;
  try {
    const person = await personDetail(id, user.id);
    return person ? NextResponse.json(person) : NextResponse.json({ error: 'Person not found' }, { status: 404 });
  } catch (error) {
    console.error('[People] Could not read a person:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
