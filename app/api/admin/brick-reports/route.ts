import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { reportInbox } from '@/lib/brick-reports';
import { sweepReports } from '@/lib/report-triage';

export const runtime = 'nodejs';

/**
 * GET /api/admin/brick-reports - the Brick reports list: every problem with its level and counts of people and reports, how many each
 * tab holds, and what is live. Counts only: no screen shows who sent a note. Super admins only.
 */
export async function GET(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  try {
    // What closes or comes back by itself is settled before the list is read. A failure here still shows the list
    await sweepReports().catch(() => console.error('[Brick reports] Could not sweep the problems.'));
    return NextResponse.json(await reportInbox(new Date(), user.id), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[Brick reports] Could not read the inbox:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
