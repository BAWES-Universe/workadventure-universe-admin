import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { PRIVATE, decisionChange } from '@/lib/decisions/admin-request';
import { COMPANY_IDS } from '@/lib/decisions/companies';
import { ConnectionError, listModels, removeConnection } from '@/lib/decisions/connections';
import { reportFailure } from '@/lib/report-failure';

export const runtime = 'nodejs';

const BODY = z.discriminatedUnion('action', [
  z.object({ action: z.literal('models'), company: z.enum(COMPANY_IDS), key: z.string().trim().min(8).max(500).optional() }).strict(),
  z.object({ action: z.literal('remove'), id: z.string().min(1).max(100) }).strict(),
]);

/**
 * POST /api/admin/decisions/connections { action } (super admins only), the company key only ever going to that company:
 *  - models { company, key? } the models it offers
 *  - remove { id } takes it out; a job using it is left with no model
 */
export async function POST(request: NextRequest) {
  const change = await decisionChange(request);
  if (change instanceof NextResponse) return change;
  const parsed = BODY.safeParse(change.json);
  if (!parsed.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  const body = parsed.data;
  try {
    if (body.action === 'models') return NextResponse.json({ models: await listModels(body.company, body.key ?? null) }, { headers: PRIVATE });
    await removeConnection(body.id, change.actorId);
    return NextResponse.json({ ok: true }, { headers: PRIVATE });
  } catch (error) {
    if (error instanceof ConnectionError) return NextResponse.json({ code: error.code, error: error.code }, { status: error.status });
    // Never the exception: it can quote the request, which carries the key
    console.error('[Decisions] connection_change_failed', { action: body.action });
    reportFailure('api/admin/decisions/connections', '[Decisions] connection_change_failed', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
