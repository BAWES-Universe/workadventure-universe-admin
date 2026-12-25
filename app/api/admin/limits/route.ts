import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { getLimitsOverview } from '@/lib/limits-overview';

export const runtime = 'nodejs';

/** GET /api/admin/limits - what each person gets, what everyone shares and how many ran out (the Limits page). Reads only. */
export async function GET(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  try {
    return NextResponse.json(await getLimitsOverview());
  } catch (error) {
    console.error('[Limits] Could not read the limits:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
