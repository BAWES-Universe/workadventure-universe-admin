import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { listIssues } from '@/lib/issues';
import { ISSUE_TABS, type IssueTab } from '@/lib/issue-types';
import { reportFailure } from '@/lib/report-failure';

export const runtime = 'nodejs';

/** GET /api/admin/issues?state=new - one tab of the Issues page and how many each tab holds. Super admins only. */
export async function GET(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  const asked = request.nextUrl.searchParams.get('state') ?? 'new';
  if (!(ISSUE_TABS as readonly string[]).includes(asked)) return NextResponse.json({ error: `state must be one of ${ISSUE_TABS.join(', ')}` }, { status: 400 });
  try {
    return NextResponse.json(await listIssues(asked as IssueTab), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[Issues] Could not read the list:', error instanceof Error ? error.message : 'unknown');
    reportFailure('api/admin/issues', '[Issues] Could not read the list', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
