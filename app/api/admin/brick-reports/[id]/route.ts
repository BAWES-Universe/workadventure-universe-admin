import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { VERSION, issuePreview } from '@/lib/report-codes';
import { verifiedReportIssue } from '@/lib/report-issue';
import { reportProblem, setReportState } from '@/lib/brick-reports';

export const runtime = 'nodejs';

type Params = { params: Promise<{ id: string }> };

const forbidden = () => NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });

/** GET /api/admin/brick-reports/:id - one problem: its counts, why it ranks where it does, and product-only occurrences. Super admins only. */
export async function GET(request: NextRequest, { params }: Params) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return forbidden();
  const { id } = await params;
  try {
    const problem = await reportProblem(id);
    if (!problem) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    return NextResponse.json(problem, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    console.error('[Brick reports] read_failed');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

// A move of a case from before the cases of this change (an earlier report: no code) is just { state }, as it always was; the issue and the release
// are what a case of this change needs.
const patchSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('new') }).strict(),
  z.object({ state: z.literal('not_a_problem') }).strict(),
  z.object({ state: z.literal('working'), issue: z.string().optional() }).strict(),
  z.object({
    state: z.literal('fixed'),
    release: z.string().regex(VERSION).optional(),
    since: z.string().datetime().optional(),
    // A suggestion only: "You can now <nowWords>.", and where "Try it" goes (the Brick's page when empty)
    nowWords: z.string().trim().max(120).optional(),
    tryLink: z.string().trim().max(300).regex(/^https:\/\/\S+$/).optional(),
  }).strict(),
]);

/** PATCH /api/admin/brick-reports/:id { state } - moves a problem to New, Working on or Fixed, or closes it as not a problem. Super admins only. */
export async function PATCH(request: NextRequest, { params }: Params) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return forbidden();
  const { id } = await params;
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
  }
  const body = patchSchema.safeParse(raw);
  if (!body.success) return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
  try {
    const problem = await reportProblem(id);
    if (!problem) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    const patch = body.data;
    const invalid = () => NextResponse.json({ error: 'Evidence required' }, { status: 409 });
    // An earlier report (no code) moves as it always did: any tab to any tab, with no issue and no release. The issue match and the steps are for the cases this change makes.
    const earlier = problem.code === null && !problem.suggestion;
    const release = patch.state === 'fixed' && patch.release ? 'v' + patch.release.replace(/^v/, '') : undefined;
    if (problem.suggestion) {
      // No issue: a suggestion's words are never published. Fixed still follows Working on, with the release it shipped in
      if (patch.state === 'working' && problem.state !== 'new') return invalid();
      if (patch.state === 'fixed' && (!release || problem.state !== 'working' || !patch.since || !problem.stateAt || new Date(patch.since).getTime() !== new Date(problem.stateAt).getTime())) return invalid();
      if (patch.state === 'fixed' && problem.wantsToHear && !patch.nowWords) return invalid();
    } else if (!earlier) {
      if (patch.state === 'working' && (!patch.issue || problem.state !== 'new' || !(await verifiedReportIssue(user.id, patch.issue, issuePreview(problem).mark)))) return invalid();
      // Mark fixed carries the working state the operator read: another operator's move to New and a new issue since is a different state
      if (patch.state === 'fixed' && (!release || problem.state !== 'working' || !problem.issue || !patch.since || !problem.stateAt || new Date(patch.since).getTime() !== new Date(problem.stateAt).getTime())) return invalid();
    }
    // Not a problem closes an open one: from New or Working on only
    if (patch.state === 'not_a_problem' && problem.state !== 'new' && problem.state !== 'working') return invalid();
    const evidence =
      patch.state === 'fixed'
        ? release
          ? { release, ...(patch.since ? { since: new Date(patch.since) } : {}), ...(patch.nowWords ? { nowWords: patch.nowWords } : {}), ...(patch.tryLink ? { tryLink: patch.tryLink } : {}) }
          : undefined
        : patch.state === 'working' && !earlier && !problem.suggestion
          ? { issue: patch.issue }
          : undefined;
    if (!(await setReportState(id, patch.state, new Date(), evidence, earlier))) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    return NextResponse.json({ state: body.data.state });
  } catch {
    console.error('[Brick reports] Could not move a problem');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
