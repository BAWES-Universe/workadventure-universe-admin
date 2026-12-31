import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { reportByNumber } from '@/lib/brick-reports';

export const runtime = 'nodejs';

type Params = { params: Promise<{ number: string }> };

/**
 * GET /api/admin/brick-reports/report/:number - one report by the number on its receipt, with its problem. Product-only, like every report
 * screen. Super admins only; a number nobody has and one taken back answer the same.
 */
export async function GET(request: NextRequest, { params }: Params) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  const { number } = await params;
  try {
    const found = await reportByNumber(number);
    if (!found) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    return NextResponse.json(found, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    console.error('[Brick reports] read_failed');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
