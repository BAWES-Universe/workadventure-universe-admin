import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';

/** The shell of every `/api/admin/added-apps` route: a super admin only, and a plain answer when something breaks. */
export async function superAdminRoute(request: NextRequest, what: string, run: () => Promise<NextResponse>): Promise<NextResponse> {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  try {
    return await run();
  } catch (error) {
    // Never the error's words: they can hold what a server sent back
    console.error(`[AddedApps] ${what} failed:`, error instanceof Error ? error.name : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
