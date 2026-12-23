import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { ownOrigin, requestOrigin } from '@/lib/origin-policy';
import { listDecisionProviders } from '@/lib/decisions/provider';
import { parseLimit } from '@/lib/decisions/spending';
import { decisionConfig } from '@/lib/decisions';
import { DecisionConfigError, LIMITS_BODY, PROMOTE_BODY, SAVE_BODY } from '@/lib/decisions/config';
import { isDecisionSlot } from '@/lib/decisions/types';

export const runtime = 'nodejs';

const BODY = z.discriminatedUnion('action', [
  z.object({ action: z.literal('save') }).extend(SAVE_BODY.shape).strict(),
  // Only real platform routes are available through the admin API. Synthetic fixtures
  // call the service directly and need neither a request nor a spending limit.
  z.object({ action: z.literal('validate'), revisionId: z.string().min(1).max(100), spendingLimit: z.string().refine((value) => parseLimit(value) !== null) }).strict(),
  z.object({ action: z.literal('promote') }).extend(PROMOTE_BODY.shape).strict(),
  z.object({ action: z.literal('limits') }).extend(LIMITS_BODY.shape).strict(),
  z.object({ action: z.literal('rollback'), revisionId: z.string().min(1).max(100), note: z.string().trim().max(500).optional() }).strict(),
]);

/**
 * POST /api/admin/decisions/:slot { action }, for a slot named discover-check, picture-check or voice-check (super admins only):
 *  - save { providerId, protocol, model, policyVersion, fallback?, voiceCalibration? } adds a Saved setting (a Universe AI provider only)
 *  - validate { revisionId, spendingLimit } runs the route tests; a setting that passes becomes the Candidate and only watches
 *  - promote { evidence, revisionId } makes the validated Candidate Live and keeps the old one for Roll back
 *  - limits { budget, paidRejectRetries } types what real checks may spend: budget is US dollars (or null: no spending) and paidRejectRetries
 *    the retries after an answer that was paid for and rejected (or null: none). Nothing is pre-filled and no number lives in code
 *  - rollback { revisionId, note? } returns to the last validated setting
 * Every call is logged with who and when. Answers with the slot as it is now.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ slot: string }> }) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  if (request.headers.has('origin') && requestOrigin(request) !== ownOrigin(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return NextResponse.json({ error: 'Invalid content type' }, { status: 415 });
  const { slot } = await params;
  if (!isDecisionSlot(slot)) return NextResponse.json({ error: 'Unknown slot' }, { status: 404 });
  let json: unknown;
  try {
    json = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  const body = BODY.safeParse(json);
  if (!body.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  try {
    const action = body.data;
    if (action.action === 'save') {
      const { action: _action, ...save } = action;
      void _action;
      await decisionConfig.save(slot, save, user.id);
    } else if (action.action === 'validate') {
      await decisionConfig.validate(slot, action.revisionId, user.id, action.spendingLimit);
    } else if (action.action === 'limits') {
      const { action: _action, ...limits } = action;
      void _action;
      await decisionConfig.setLimits(slot, limits, user.id);
    } else if (action.action === 'promote') {
      await decisionConfig.promote(slot, action.evidence, user.id, action.revisionId);
    } else {
      await decisionConfig.rollback(slot, action.note ?? null, user.id, action.revisionId);
    }
    return NextResponse.json({ slot: await decisionConfig.view(slot, await listDecisionProviders()) }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    if (error instanceof DecisionConfigError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    console.error('[Decisions] slot_change_failed', { slot });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
