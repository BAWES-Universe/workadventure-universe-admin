import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { changeAppLimits, readAppLimits } from '@/lib/app-limits';

export async function GET(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  return NextResponse.json(await readAppLimits(), { headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  try {
    const { patch } = await request.json();
    return NextResponse.json(await readAppLimits(patch));
  } catch {
    return NextResponse.json({ error: 'Check the proposed settings.' }, { status: 400 });
  }
}

export async function PATCH(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  try {
    await changeAppLimits(await request.json(), user.id);
    return NextResponse.json({ saved: true });
  } catch {
    return NextResponse.json({ error: 'Could not confirm. Reload the plan and check the amounts, funding and dates.' }, { status: 409 });
  }
}
