import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { issueDetail, moveIssue } from '@/lib/issues';
import { reportFailure } from '@/lib/report-failure';

export const runtime = 'nodejs';

const moveSchema = z.object({ state: z.enum(['new', 'working', 'fixed', 'not_a_problem']), seenAt: z.string().datetime().optional() }).strict();
const refused = () => NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
const gone = () => NextResponse.json({ error: 'Not found' }, { status: 404 });

/** GET /api/admin/issues/:key - why it happens, who it stopped and each time. Names are in it for limit issues only. Super admins only. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return refused();
  const { key } = await params;
  try {
    const detail = await issueDetail(key);
    return detail ? NextResponse.json(detail, { headers: { 'Cache-Control': 'no-store' } }) : gone();
  } catch (error) {
    console.error('[Issues] Could not read an issue:', error instanceof Error ? error.message : 'unknown');
    reportFailure('api/admin/issues/[key]', '[Issues] Could not read an issue', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/** PATCH /api/admin/issues/:key { state, seenAt? } - moves it to another tab. A player report is handled on the world's Safety page, not here. */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return refused();
  const { key } = await params;
  const body = moveSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
  try {
    const { state, seenAt } = body.data;
    return (await moveIssue(key, state, undefined, new Date(), seenAt ? new Date(seenAt) : undefined)) ? NextResponse.json({ state }) : gone();
  } catch (error) {
    console.error('[Issues] Could not move an issue:', error instanceof Error ? error.message : 'unknown');
    reportFailure('api/admin/issues/[key]', '[Issues] Could not move an issue', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
