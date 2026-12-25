import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { listPeople } from '@/lib/people-overview';

export const runtime = 'nodejs';

/** GET /api/admin/people?tab=stopped|extra|everyone&q= - who a limit stopped, who has extra, or anyone found by name or email. */
export async function GET(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  const tab = request.nextUrl.searchParams.get('tab') ?? 'stopped';
  if (tab !== 'stopped' && tab !== 'extra' && tab !== 'everyone') return NextResponse.json({ error: 'tab must be stopped, extra or everyone' }, { status: 400 });
  try {
    return NextResponse.json(await listPeople(tab, request.nextUrl.searchParams.get('q') ?? ''));
  } catch (error) {
    console.error('[People] Could not list:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
