import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { appRowsOf } from '@/lib/app-demand';
import { topApps } from '@/lib/provider-apps/directory';

export const runtime = 'nodejs';

const FOUND_MAX = 10;

/** GET /api/admin/apps-find?q= - "Apps: use and demand": the first Apps of the directory with this name, used or not. Super admins only. */
export async function GET(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  const q = (request.nextUrl.searchParams.get('q') ?? '').trim();
  if (!q || q.length > 100) return NextResponse.json({ error: 'Type the name of an App' }, { status: 400 });
  try {
    return NextResponse.json({ apps: await appRowsOf(await topApps(q, FOUND_MAX, { withSetup: true, includeDisabled: true })) });
  } catch (error) {
    console.error('[Apps find] Could not look for the App:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
