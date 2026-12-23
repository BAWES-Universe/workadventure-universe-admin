import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { prisma } from '@/lib/db';
import { isSuperAdmin } from '@/lib/super-admin';
import { PRIVATE, decisionChange } from '@/lib/decisions/admin-request';
import { openingCounts, reopenAfterSettings } from '@/lib/page-opener/openings';
import { OPENER_BODY, readOpenerSettings, saveOpenerSettings } from '@/lib/page-opener/settings';

export const runtime = 'nodejs';

/**
 * GET /api/admin/decisions/pages - how pages are opened before they are checked: the settings, how many pages wait and why, and
 * how many could not be shown. No page content is in it. Super admins only.
 */
export async function GET(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  try {
    const [settings, counts] = await Promise.all([readOpenerSettings(prisma), openingCounts()]);
    return NextResponse.json({ ...settings, ...counts }, { headers: PRIVATE });
  } catch {
    console.error('[PageOpener] settings_read_failed');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/** POST /api/admin/decisions/pages - every setting, an empty one going back to its starting value. */
export async function POST(request: NextRequest) {
  const change = await decisionChange(request);
  if (change instanceof NextResponse) return change;
  const parsed = OPENER_BODY.safeParse(change.json);
  if (!parsed.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  try {
    await saveOpenerSettings(prisma, parsed.data);
    await reopenAfterSettings();
    return NextResponse.json({ ok: true }, { headers: PRIVATE });
  } catch {
    console.error('[PageOpener] settings_save_failed');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
