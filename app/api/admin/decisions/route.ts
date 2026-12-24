import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { decisionConfig } from '@/lib/decisions';
import { DecisionConfigError } from '@/lib/decisions/config';
import { reportFailure } from '@/lib/report-failure';

export const runtime = 'nodejs';

/**
 * GET /api/admin/decisions - the two slots of Universe AI "Decisions" (Discover check, Picture check): what is Live, the
 * Candidate that only watches, where Roll back would go, every setting with its route tests, and the latest changes.
 * `chooseProvider` is true while no route is live: nothing is approved automatically then. Super admins only.
 */
export async function GET(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  try {
    return NextResponse.json({ slots: await decisionConfig.views() });
  } catch (error) {
    if (error instanceof DecisionConfigError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    console.error('[Decisions] Could not list the slots:', error instanceof Error ? error.name : 'unknown');
    reportFailure('api/admin/decisions', '[Decisions] Could not list the slots', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
