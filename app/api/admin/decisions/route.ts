import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { PRIVATE, decisionChange } from '@/lib/decisions/admin-request';
import { TERMS_CHECKED } from '@/lib/decisions/companies';
import { DecisionConfigError } from '@/lib/decisions/config';
import { reportFailure } from '@/lib/report-failure';
import { ConnectionError } from '@/lib/decisions/connections';
import { decisionConfig } from '@/lib/decisions';
import { decisionScreen } from '@/lib/decisions/screen';
import { ADD_BODY, TRY_BODY, TestTooDear, USE_BODY, addAndTry, tryConnection, promoteTried } from '@/lib/decisions/setup';

export const runtime = 'nodejs';

/**
 * GET /api/admin/decisions - the Decision models screens: the connected models, for each check the model in use, the one being
 * tried and where Go back would go, the monthly amount and what it has used. Super admins only.
 */
export async function GET(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  try {
    return NextResponse.json(await decisionScreen(), { headers: PRIVATE });
  } catch (error) {
    if (error instanceof DecisionConfigError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    console.error('[Decisions] slot_read_failed');
    reportFailure('api/admin/decisions', '[Decisions] Could not list the slots', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

const BODY = z.discriminatedUnion('action', [
  ADD_BODY.extend({ action: z.literal('add') }),
  TRY_BODY.extend({ action: z.literal('try') }),
  USE_BODY.extend({ action: z.literal('use') }),
  z.object({ action: z.literal('month'), amount: z.string().max(30).nullable() }).strict(),
]);

/**
 * POST /api/admin/decisions { action } (super admins only), the company key only ever going to that company:
 *  - add { company, key, model, address?, us?, spendingLimit } two made-up lines, then the model is saved and tried on both jobs
 *    within the typed amount
 *  - try { connectionId, secondId?, jobs, spendingLimit } tries a connected model on the made-up test sets
 *  - use { revisions } the models tried become the ones that decide
 *  - month { amount } the one monthly amount all jobs share (null: empty, so nothing is checked)
 */
export async function POST(request: NextRequest) {
  const change = await decisionChange(request);
  if (change instanceof NextResponse) return change;
  const parsed = BODY.safeParse(change.json);
  if (!parsed.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  const body = parsed.data;
  const actor = change.actorId;
  try {
    if (body.action === 'add') {
      const { action: _action, spendingLimit, termsSeen, ...connection } = body;
      if (termsSeen !== TERMS_CHECKED) return NextResponse.json({ code: 'terms_changed', error: 'terms_changed' }, { status: 409 });
      return NextResponse.json(await addAndTry(connection, spendingLimit, actor), { headers: PRIVATE });
    }
    if (body.action === 'try') {
      const { action: _action, ...trial } = body;
      return NextResponse.json({ tests: await tryConnection(trial, actor) }, { headers: PRIVATE });
    }
    if (body.action === 'use') await promoteTried({ revisions: body.revisions }, actor);
    else await decisionConfig.setMonth(body.amount, actor);
    return NextResponse.json({ ok: true }, { headers: PRIVATE });
  } catch (error) {
    if (error instanceof TestTooDear) return NextResponse.json({ code: error.code, error: error.code, atMostMicros: error.atMostMicros }, { status: error.status });
    if (error instanceof ConnectionError) return NextResponse.json({ code: error.code, error: error.code }, { status: error.status });
    if (error instanceof DecisionConfigError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    // Never the exception: it can quote a request, which carries a key
    console.error('[Decisions] change_failed', { action: body.action });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
