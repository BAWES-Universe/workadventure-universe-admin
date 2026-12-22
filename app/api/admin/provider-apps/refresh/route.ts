import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { adapterIsOn } from '@/lib/app-adapter';
import { refreshProviderApps } from '@/lib/provider-apps/refresh';
import { reportFailure } from '@/lib/report-failure';

export const runtime = 'nodejs';

async function superAdmin(request: NextRequest) {
  const user = await getSessionUser(request);
  return user && isSuperAdmin(user.email) ? user : null;
}
const refused = () => NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
const off = () => NextResponse.json({ error: 'Not found' }, { status: 404 });

async function state() {
  const [sync, total, missing] = await Promise.all([
    prisma.providerAppSync.findUnique({ where: { id: 'main' } }),
    prisma.providerApp.count(),
    prisma.providerApp.count({ where: { missingSince: { not: null } } }),
  ]);
  return { refreshedAt: sync?.refreshedAt ?? null, count: sync?.lastCount ?? 0, heldBackCount: sync?.heldBackCount ?? null, total, missing };
}

/** GET /api/admin/provider-apps/refresh - when the list of Apps was last read, how many there are, and how many the last read that was held back had. */
export async function GET(request: NextRequest) {
  if (!(await superAdmin(request))) return refused();
  if (!adapterIsOn()) return off();
  return NextResponse.json(await state());
}

/** POST /api/admin/provider-apps/refresh - reads the list of Apps now ("refresh now"). A shorter list than the one kept is held back, as on the daily read. */
export async function POST(request: NextRequest) {
  if (!(await superAdmin(request))) return refused();
  if (!adapterIsOn()) return off();
  try {
    const outcome = await refreshProviderApps(true);
    return NextResponse.json({ outcome, ...(await state()) });
  } catch (error) {
    console.error('[ProviderApps] Refresh failed:', error instanceof Error ? error.message : 'unknown');
    reportFailure('api/admin/provider-apps/refresh', '[ProviderApps] Refresh failed', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
