import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { KEEP_DAYS_RANGE, countOlderThan, getKeepDays, isKeepDays, saveKeepDays } from '@/lib/visit-retention';

export const runtime = 'nodejs';

const WRONG_DAYS = `Type a whole number of days from ${KEEP_DAYS_RANGE.min} to ${KEEP_DAYS_RANGE.max}, or leave it empty to keep them all.`;

/** GET /api/admin/visit-records[?preview=N] - how long visit records are kept, and with `preview`, how many N days would delete now. */
export async function GET(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  const preview = new URL(request.url).searchParams.get('preview');
  if (preview !== null && !isKeepDays(Number(preview))) return NextResponse.json({ error: WRONG_DAYS }, { status: 400 });
  try {
    const keepDays = await getKeepDays();
    const wouldDelete = preview === null ? undefined : await countOlderThan(Number(preview));
    return NextResponse.json({ keepDays, range: KEEP_DAYS_RANGE, wouldDelete });
  } catch (error) {
    console.error('[Visits] Could not read the setting:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/** PUT /api/admin/visit-records { keepDays: number | null } - null keeps every record. */
export async function PUT(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  const keepDays = (body as { keepDays?: unknown } | null)?.keepDays;
  if (keepDays !== null && !isKeepDays(keepDays)) return NextResponse.json({ error: WRONG_DAYS }, { status: 400 });
  try {
    await saveKeepDays(keepDays, user.id);
    return NextResponse.json({ keepDays, range: KEEP_DAYS_RANGE });
  } catch (error) {
    console.error('[Visits] Could not save the setting:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
