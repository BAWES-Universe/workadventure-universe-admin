import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { decisionConfig } from '@/lib/decisions';
import { PRIVATE, decisionChange } from '@/lib/decisions/admin-request';
import { DecisionConfigError, LIMITS_BODY, PROMOTE_BODY, SURE_RANGE } from '@/lib/decisions/config';
import { isDecisionSlot } from '@/lib/decisions/types';
import { reportFailure } from '@/lib/report-failure';

export const runtime = 'nodejs';

const id = z.string().min(1).max(100);
const BODY = z.discriminatedUnion('action', [
  z.object({ action: z.literal('promote') }).extend(PROMOTE_BODY.shape).strict(),
  z.object({ action: z.literal('stop'), revisionId: id }).strict(),
  z.object({ action: z.literal('watch'), revisionId: id }).strict(),
  z.object({ action: z.literal('sure'), revisionId: id, sure: z.number().min(SURE_RANGE.min).max(SURE_RANGE.max) }).strict(),
  z.object({ action: z.literal('limits') }).extend(LIMITS_BODY.shape).strict(),
  z.object({ action: z.literal('rollback'), revisionId: id }).strict(),
]);

/**
 * POST /api/admin/decisions/:slot { action }, for a check named discover-check, picture-check or voice-check (super admins only):
 *  - promote { revisionId } Use: the model being tried becomes the one in use, and the old one is kept for Go back
 *  - stop { revisionId } Stop trying
 *  - watch { revisionId } the second yes: the Discover or picture model being tried may also see real published items
 *  - sure { revisionId, sure } how sure the model in use must be; saved beside the old value so Go back returns to it
 *  - limits { paidRejectRetries } how often a rejected paid answer is asked for again (null: the standard number)
 *  - rollback { revisionId } Go back to the last one
 * Every change is logged with who and when. Answers with the job as it is now.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ slot: string }> }) {
  const change = await decisionChange(request);
  if (change instanceof NextResponse) return change;
  const { slot } = await params;
  if (!isDecisionSlot(slot)) return NextResponse.json({ error: 'Unknown slot' }, { status: 404 });
  const parsed = BODY.safeParse(change.json);
  if (!parsed.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  const actor = change.actorId;
  try {
    const body = parsed.data;
    if (body.action === 'promote') {
      await decisionConfig.promote(slot, body.evidence ?? '', actor, body.revisionId);
    } else if (body.action === 'stop') {
      await decisionConfig.stop(slot, body.revisionId, actor);
    } else if (body.action === 'watch') {
      await decisionConfig.watch(slot, body.revisionId, actor);
    } else if (body.action === 'sure') {
      await decisionConfig.setSure(slot, body.revisionId, body.sure, actor);
    } else if (body.action === 'limits') {
      const { action: _action, ...limits } = body;
      await decisionConfig.setLimits(slot, limits, actor);
    } else {
      await decisionConfig.rollback(slot, null, actor, body.revisionId);
    }
    return NextResponse.json({ slot: await decisionConfig.view(slot) }, { headers: PRIVATE });
  } catch (error) {
    if (error instanceof DecisionConfigError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    console.error('[Decisions] slot_change_failed', { slot });
    reportFailure('api/admin/decisions/[slot]', '[Decisions] Could not change the slot', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
