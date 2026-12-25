import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { getAppUseReport } from '@/lib/app-use-report';

export const runtime = 'nodejs';

/** GET /api/admin/app-use - this month's App use against the two monthly limits, and who has run out (the Limits page). */
export async function GET(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  try {
    return NextResponse.json(await getAppUseReport());
  } catch (error) {
    console.error('[AppUseReport] Could not read this month:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
