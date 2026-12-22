import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { issuePreview } from '@/lib/report-codes';
import { createReportIssue } from '@/lib/report-issue';
import { reportProblem, setReportState } from '@/lib/brick-reports';

export const runtime = 'nodejs';

// Problems whose issue is being opened right now: a second press (another tab) must not open a second one
const opening = new Set<string>();

/**
 * POST /api/admin/brick-reports/:id/issue - the operator approved the draft on screen: opens it in the repository with their own GitHub
 * connection, links it and moves the problem to Working on. The draft is rebuilt here from the problem; nothing in the request is published.
 * `no_github` when their connection can't do it: the page then offers the draft on GitHub and the link box. Super admins only.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  const { id } = await params;
  if (opening.has(id)) return NextResponse.json({ error: 'moved' }, { status: 409 });
  opening.add(id);
  try {
    const problem = await reportProblem(id);
    if (!problem) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    if (problem.code === null || problem.state !== 'new') return NextResponse.json({ error: 'moved' }, { status: 409 });
    const issue = await createReportIssue(user.id, issuePreview(problem));
    if (!issue) return NextResponse.json({ error: 'no_github' }, { status: 409 });
    if (!(await setReportState(id, 'working', new Date(), { issue }))) return NextResponse.json({ error: 'moved' }, { status: 409 });
    return NextResponse.json({ issue });
  } catch {
    console.error('[Brick reports] Could not open an issue');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  } finally {
    opening.delete(id);
  }
}
