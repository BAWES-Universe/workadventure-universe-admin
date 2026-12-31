import { NextRequest, NextResponse } from 'next/server';
import { validateServiceToken } from '@/lib/service-tokens';
import { fromTurn } from '@/lib/brick-teaching/rules';
import { offer } from '@/lib/brick-teaching/service';

export const runtime = 'nodejs';

// Only Game's direct message handler can create an offer. A signed-in browser cannot supply its own turn.
export async function POST(request: NextRequest) {
  if (!validateServiceToken(request)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const body = fromTurn.safeParse(await request.json().catch(() => null));
  if (!body.success) return NextResponse.json({ error: 'invalid' }, { status: 400 });
  try {
    return NextResponse.json({ offer: await offer(body.data) }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch {
    return NextResponse.json({ error: 'retry' }, { status: 503 });
  }
}
