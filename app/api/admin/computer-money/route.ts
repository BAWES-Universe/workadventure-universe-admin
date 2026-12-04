import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { readComputerMoney } from '@/lib/computer-money';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The read-only screen is shown only where this is switched on (the dev server first): off, the route does not exist and the Limits page is exactly as it was. */
export const computerMoneyScreenOn = (): boolean => process.env.COMPUTER_MONEY_SCREEN === 'on';

/**
 * GET /api/admin/computer-money - "Computers and money", read only (design v5.1, stage 1): the month's budget in its parts, what blocks new work,
 * the jobs waiting, paused or recently stopped, and a cross-check of the totals. There is no PATCH or POST here: nothing about it saves,
 * reserves, notifies or starts anything, and no admission rule reads it.
 */
export async function GET(request: NextRequest) {
  if (!computerMoneyScreenOn()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  try {
    const money = await readComputerMoney();
    return NextResponse.json(money, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[ComputerMoney] Could not read the month:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
