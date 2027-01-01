import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { VERSION, issuePreview } from '@/lib/report-codes';
import { verifiedReportIssue } from '@/lib/report-issue';
import { answerPair, moveProblem, reportProblem, setLevelByHand, type Move } from '@/lib/brick-reports';
import { LEVELS, publicIssueAllowed } from '@/lib/report-level';

export const runtime = 'nodejs';

type Params = { params: Promise<{ id: string }> };

const forbidden = () => NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });

/** GET /api/admin/brick-reports/:id - one problem: its counts, its level and why, and product-only occurrences. Super admins only. */
export async function GET(request: NextRequest, { params }: Params) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return forbidden();
  const { id } = await params;
  try {
    const problem = await reportProblem(id, new Date(), user.id);
    if (!problem) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    return NextResponse.json(problem, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    console.error('[Brick reports] read_failed');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

const patchSchema = z.union([
  z.object({ state: z.enum(['new', 'ignored', 'not_planned', 'not_a_problem']) }).strict(),
  z.object({ state: z.literal('working'), issue: z.string().optional() }).strict(),
  // A case with a reason code says what fixed it; an earlier report (no code) may just be marked
  z
    .object({
      state: z.literal('fixed'),
      by: z.enum(['game', 'orbit', 'setting']).optional(),
      release: z.string().regex(VERSION).optional(),
      done: z.string().max(200).optional(),
      since: z.string().datetime().nullable().optional(),
    })
    .strict(),
  z.object({ state: z.literal('same_as'), other: z.string().min(1).max(100) }).strict(),
  z.object({ level: z.enum(LEVELS).nullable() }).strict(),
  z.object({ pair: z.string().min(1).max(100), same: z.boolean() }).strict(),
]);

/**
 * PATCH /api/admin/brick-reports/:id - moves or closes a problem ({ state }), sets its level by hand ({ level }, null is back to
 * automatic), or answers "Looks like the same problem" ({ pair, same }). Super admins only.
 */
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
  const moved = () => NextResponse.json({ error: 'moved' }, { status: 409 });
  try {
    const patch = body.data;
    if ('level' in patch) return (await setLevelByHand(id, patch.level, user.id)) ? NextResponse.json({ level: patch.level }) : moved();
    if ('pair' in patch) {
      const answered = await answerPair(id, patch.pair, patch.same, user.id);
      return answered ? NextResponse.json(answered) : moved();
    }
    const problem = await reportProblem(id);
    if (!problem) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    let move: Move;
    if (patch.state === 'working') {
      // A case is Working on only with its own issue, checked with the operator's GitHub connection
      if (problem.code !== null && (!patch.issue || problem.state !== 'new' || !publicIssueAllowed(problem.facts) || !(await verifiedReportIssue(user.id, patch.issue, issuePreview(problem).mark)))) return moved();
      move = { to: 'working', ...(problem.code === null ? {} : { issue: patch.issue }) };
    } else if (patch.state === 'fixed') {
      // A page opened before this release names a version without saying whose: it was always the game's
      move = { to: 'fixed', by: patch.by ?? (patch.release ? 'game' : undefined), release: patch.release, done: patch.done, since: patch.since ? new Date(patch.since) : null };
    } else if (patch.state === 'same_as') {
      move = { to: 'same_as', other: patch.other };
    } else {
      move = { to: patch.state };
    }
    // A grouped report's page is its problem's: what is pressed there moves that problem. New on the grouped one takes it out again
    const target = patch.state === 'new' ? id : problem.id;
    if (!(await moveProblem(target, move, user.id))) return moved();
    return NextResponse.json({ state: patch.state });
  } catch {
    console.error('[Brick reports] Could not move a problem');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
