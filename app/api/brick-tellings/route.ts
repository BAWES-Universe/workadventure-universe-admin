import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { requireServiceToken } from '@/lib/service-tokens';
import { keepTelling, tellingsToSay } from '@/lib/brick-tell';
import { announceStops } from '@/lib/stops/announce';
import { remindUnanswered } from '@/lib/assistance';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const toldSchema = z.object({ id: z.string().min(1).max(64), outcome: z.enum(['said', 'undeliverable']), why: z.string().max(20).optional() }).strict();

function guard(request: NextRequest): NextResponse | null {
  try {
    requireServiceToken(request);
    return null;
  } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
}

/**
 * GET /api/brick-tellings - what people's own Bricks are to tell them now. The bot server says each in the person's chat with the
 * first of their Bricks that has one, then confirms it below. Asking is also when stops are looked at. Auth: service token only.
 */
export async function GET(request: NextRequest) {
  const denied = guard(request);
  if (denied) return denied;
  try {
    await announceStops().catch((error) => {
      Sentry.captureException(error, { tags: { area: 'stops' } });
      console.error('[Stops] Could not look for stops to tell:', error instanceof Error ? error.message : 'unknown');
    });
    await remindUnanswered().catch((error) => {
      Sentry.captureException(error, { tags: { area: 'assistance' } });
      console.error('[Assistance] Could not remind:', error instanceof Error ? error.message : 'unknown');
    });
    return NextResponse.json({ tellings: await tellingsToSay() }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'brick-tellings' } });
    console.error('[Tellings] Could not list what to say:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/** POST /api/brick-tellings { id, outcome, why? } - it reached the chat (`said`), or it never can (`undeliverable`). Safe to say twice. */
export async function POST(request: NextRequest) {
  const denied = guard(request);
  if (denied) return denied;
  try {
    const parsed = toldSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
    const kept = await keepTelling(parsed.data.id, parsed.data.outcome === 'said' ? { said: true } : { said: false, why: parsed.data.why ?? 'refused' });
    return kept ? NextResponse.json({ ok: true }) : NextResponse.json({ error: 'Not found' }, { status: 404 });
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'brick-tellings' } });
    console.error('[Tellings] Could not keep what was said:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
