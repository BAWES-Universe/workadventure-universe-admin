import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { prisma } from '@/lib/db';
import { createReportIssue } from '@/lib/report-issue';
import { issueDetail, moveIssue } from '@/lib/issues';
import { issueDraft } from '@/lib/issue-words';
import { reportFailure } from '@/lib/report-failure';

export const runtime = 'nodejs';

const reviewedSchema = z.object({ title: z.string(), body: z.string() }).strict();
/** Long enough for a token renewal, the look through open issues and the create. */
const LOCK_MS = 120_000;
/** No GitHub request starts after this, so the last one ends while the lock is still held. */
const GITHUB_MS = 80_000;

/**
 * POST /api/admin/issues/:key/issue { title, body } - opens the draft the super admin read, with their own GitHub connection, links it and
 * moves the issue to Working on. The draft is rebuilt here and only that is published; the request's copy is just compared with it.
 * The answers are those of the Brick reports issue route: `changed`, `busy`, `no_github`, `unavailable`.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  const { key } = await params;
  const reviewed = reviewedSchema.safeParse(await request.json().catch(() => null));
  if (!reviewed.success) return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
  const no = (error: string, status = 409, issue?: string) => NextResponse.json({ error, ...(issue ? { issue } : {}) }, { status });
  try {
    return await prisma.$transaction(
      async (tx) => {
        // One open at a time per issue, across tabs, operators and Orbit processes. Held by the database until this returns.
        const [{ locked }] = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtextextended(${'issue-page:' + key}, 0)) AS locked`;
        if (!locked) return no('busy');
        const detail = await issueDetail(key);
        if (!detail?.draft) return no('Not found', 404);
        if (detail.state !== 'new') return no('moved');
        if (detail.draft.title !== reviewed.data.title || detail.draft.body !== reviewed.data.body) return no('changed');
        // Every open issue is looked through: one with this cause's mark may be older than anything still in the records
        const made = await createReportIssue(user.id, issueDraft(detail), detail.issue, { until: Date.now() + GITHUB_MS });
        if (made === 'no_github') return no(made);
        if (made === 'unavailable') return no(made, 503);
        // The issue is public by now: whatever stops the link, the answer carries its address
        if (!(await moveIssue(key, 'working', made.issue).catch(() => false))) return no('moved', 409, made.issue);
        return NextResponse.json({ issue: made.issue });
      },
      { timeout: LOCK_MS },
    );
  } catch (error) {
    console.error('[Issues] Could not open an issue');
    reportFailure('api/admin/issues/[key]/issue', '[Issues] Could not open an issue', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
