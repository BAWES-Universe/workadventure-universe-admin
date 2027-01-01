import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { prisma } from '@/lib/db';
import { issuePreview } from '@/lib/report-codes';
import { createReportIssue } from '@/lib/report-issue';
import { moveProblem, reportProblem } from '@/lib/brick-reports';
import { publicIssueAllowed } from '@/lib/report-level';

export const runtime = 'nodejs';

/** The draft the operator had on screen when they pressed Create. */
const reviewedSchema = z.object({ title: z.string(), body: z.string() }).strict();
/** Long enough for a token renewal, the look through open issues and the create. */
const LOCK_MS = 120_000;
/** No GitHub request starts after this, so the last one ends (GITHUB_TIMEOUT_MS) while the lock is still held. */
const GITHUB_MS = 80_000;

/**
 * POST /api/admin/brick-reports/:id/issue { title, body } - the operator approved the draft on screen: opens it in the repository with
 * their own GitHub connection, links it and moves the problem to Working on. The draft is rebuilt here from the problem and only that is
 * published; the request's copy is just compared with it, so `changed` means the counts moved since they read it. `no_github` when their
 * connection can't do it: the page then offers the draft on GitHub and the link box. `unavailable` when GitHub did not answer clearly.
 * Super admins only.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  const { id } = await params;
  const reviewed = reviewedSchema.safeParse(await request.json().catch(() => null));
  if (!reviewed.success) return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
  const no = (error: string, status = 409, issue?: string) => NextResponse.json({ error, ...(issue ? { issue } : {}) }, { status });
  try {
    return await prisma.$transaction(
      async (tx) => {
        // Counted from here, as the transaction's own time is: what is read before GitHub is asked uses up part of it
        const until = Date.now() + GITHUB_MS;
        // One open at a time per problem, across tabs, operators and Orbit processes. Held by the database until this returns.
        // A grouped report's page opens its problem's issue, so it takes that problem's lock
        const asked = await tx.brickReportProblem.findUnique({ where: { id }, select: { sameAsId: true } });
        const root = asked?.sameAsId ?? id;
        const [{ locked }] = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtextextended(${'brick-report-issue:' + root}, 0)) AS locked`;
        if (!locked) return no('busy');
        const problem = await reportProblem(id);
        if (!problem) return no('Not found', 404);
        // Grouped between the two reads: the lock held is not its problem's
        if (problem.id !== root) return no('moved');
        if (problem.code === null || problem.state !== 'new' || !publicIssueAllowed(problem.facts)) return no('moved');
        const draft = issuePreview(problem);
        if (draft.title !== reviewed.data.title || draft.body !== reviewed.data.body) return no('changed');
        // The case's own start: the page's "first seen" is the oldest report still kept, which may be later than an issue already opened
        const { firstSeenAt } = await tx.brickReportProblem.findUniqueOrThrow({ where: { id: problem.id }, select: { firstSeenAt: true } });
        const made = await createReportIssue(user.id, draft, problem.issue, { since: firstSeenAt.toISOString(), until });
        if (made === 'no_github') return no(made);
        if (made === 'unavailable') return no(made, 503);
        // Moved meanwhile (closed as not a problem, or its notes taken back): say where the issue is, so it can be closed
        // The issue is public by now: whatever stops the link, the answer carries its address
        // A grouped report's page is its problem's: the link goes there
        const linked = await moveProblem(problem.id, { to: 'working', issue: made.issue }, user.id).catch(() => false);
        if (!linked) return no('moved', 409, made.issue);
        return NextResponse.json({ issue: made.issue });
      },
      { timeout: LOCK_MS },
    );
  } catch {
    console.error('[Brick reports] Could not open an issue');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
