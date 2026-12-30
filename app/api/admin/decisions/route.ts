import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { listDecisionProviders } from '@/lib/decisions/provider';
import { decisionConfig } from '@/lib/decisions';
import { DecisionConfigError } from '@/lib/decisions/config';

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
    const providers = await listDecisionProviders();
    return NextResponse.json({ providers, slots: await decisionConfig.views(providers) }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    if (error instanceof DecisionConfigError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    console.error('[Decisions] slot_read_failed');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
