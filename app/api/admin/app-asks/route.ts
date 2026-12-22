import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { adapterIsOn } from '@/lib/app-adapter';
import { askedReport } from '@/lib/provider-apps/asks';
import { reportFailure } from '@/lib/report-failure';

export const runtime = 'nodejs';

/**
 * GET /api/admin/app-asks - "Apps people asked for": the Apps that need a one-time sign-in setup with how many people asked (most asked
 * first), and the names asked for that are not Apps on the list. Counts only. Super admins only. 404 while the adapter is off.
 */
export async function GET(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  if (!adapterIsOn()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  try {
    return NextResponse.json(await askedReport());
  } catch (error) {
    console.error('[Apps asked] Could not build the report:', error instanceof Error ? error.message : 'unknown');
    reportFailure('api/admin/app-asks', '[Apps asked] Could not build the report', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
