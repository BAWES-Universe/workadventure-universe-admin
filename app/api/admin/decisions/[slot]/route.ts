import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { decisionConfig } from '@/lib/decisions';
import { DecisionConfigError, PROMOTE_BODY, SAVE_BODY } from '@/lib/decisions/config';
import { isDecisionSlot } from '@/lib/decisions/types';
import { reportFailure } from '@/lib/report-failure';

export const runtime = 'nodejs';

const BODY = z.discriminatedUnion('action', [
  z.object({ action: z.literal('save') }).extend(SAVE_BODY.shape).strict(),
  z.object({ action: z.literal('validate'), revisionId: z.string().min(1).max(100) }).strict(),
  z.object({ action: z.literal('promote') }).extend(PROMOTE_BODY.shape).strict(),
  z.object({ action: z.literal('rollback'), note: z.string().trim().max(500).optional() }).strict(),
]);

/**
 * POST /api/admin/decisions/:slot { action }, for a slot named discover-check or picture-check (super admins only):
 *  - save { providerId, protocol, model, policyVersion, fallback? } adds a Saved setting (a Universe AI provider only)
 *  - validate { revisionId } runs the route tests; a setting that passes becomes the Candidate and only watches
 *  - promote { evidence, revisionId } makes the validated Candidate Live and keeps the old one for Roll back
 *  - rollback { note? } returns to the last validated setting
 * Every call is logged with who and when. Answers with the slot as it is now.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ slot: string }> }) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  const { slot } = await params;
  if (!isDecisionSlot(slot)) return NextResponse.json({ error: 'Unknown slot' }, { status: 404 });
  let json: unknown;
  try {
    json = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  const body = BODY.safeParse(json);
  if (!body.success) return NextResponse.json({ error: 'Invalid request', issues: body.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`) }, { status: 400 });
  try {
    const action = body.data;
    if (action.action === 'save') {
      const { action: _action, ...save } = action;
      void _action;
      await decisionConfig.save(slot, save, user.id);
    } else if (action.action === 'validate') {
      await decisionConfig.validate(slot, action.revisionId, user.id);
    } else if (action.action === 'promote') {
      await decisionConfig.promote(slot, action.evidence, user.id, action.revisionId);
    } else {
      await decisionConfig.rollback(slot, action.note ?? null, user.id);
    }
    return NextResponse.json({ slot: await decisionConfig.view(slot) });
  } catch (error) {
    if (error instanceof DecisionConfigError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    console.error('[Decisions] Could not change the slot:', error instanceof Error ? error.name : 'unknown');
    reportFailure('api/admin/decisions/[slot]', '[Decisions] Could not change the slot', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
