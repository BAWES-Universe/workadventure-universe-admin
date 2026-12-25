import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { sayNo } from '@/lib/people-overview';

export const runtime = 'nodejs';

/** POST /api/admin/people/:id/say-no - closes what the person asked for, giving nothing. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  const { id } = await params;
  try {
    return NextResponse.json({ answered: await sayNo(id) });
  } catch (error) {
    console.error('[People] Could not say no:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
