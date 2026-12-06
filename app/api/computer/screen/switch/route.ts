import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { requireServiceToken } from '@/lib/service-tokens';
import { switchScreen } from '@/lib/computer-screen';

export const runtime = 'nodejs';

/**
 * POST /api/computer/screen/switch   { ticket, from, socket }
 * Asked by the bot server only (service token). An open WATCH socket (`from`, the ticket it was opened with) becomes an INPUT socket with the person's input `ticket`, without being
 * opened again. Looked at as an open is; no new link to the machine is made. Never wakes a machine.
 */
export async function POST(request: NextRequest) {
  try {
    requireServiceToken(request);
    const body = (await request.json().catch(() => null)) as { ticket?: unknown; from?: unknown; socket?: unknown } | null;
    return NextResponse.json(await switchScreen(body?.ticket, body?.from, body?.socket), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    Sentry.captureException(error, { tags: { area: 'computer' } });
    console.error('[Computer] The screen call failed:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
