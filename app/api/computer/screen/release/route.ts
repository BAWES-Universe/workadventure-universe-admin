import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { requireServiceToken } from '@/lib/service-tokens';
import { releaseScreen } from '@/lib/computer-screen';

export const runtime = 'nodejs';

/**
 * POST /api/computer/screen/release   { ticket, socket }
 * Asked by the bot server only (service token). A named input socket has stopped sending the person's input and proved what it sent has arrived: a hand back need not wait out its lease.
 */
export async function POST(request: NextRequest) {
  try {
    requireServiceToken(request);
    const body = (await request.json().catch(() => null)) as { ticket?: unknown; socket?: unknown } | null;
    return NextResponse.json(await releaseScreen(body?.ticket, body?.socket), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    Sentry.captureException(error, { tags: { area: 'computer' } });
    console.error('[Computer] The screen call failed:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
