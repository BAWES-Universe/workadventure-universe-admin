import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { requireServiceToken } from '@/lib/service-tokens';
import { givePlacesBack, readReplyNames, renewPlaces } from '@/lib/reply-places';

/**
 * POST /api/bots/reply-places
 * The replies a bot server is making hold their places in the usage limits (lib/reply-places.ts).
 * Body: { renew?: [{ botId, replyId }], ended?: [{ botId, replyId }] }. `renew`: still being made, asked every 30 seconds in one call for all
 * of them. `ended`: over with no usage to report (nothing was asked of a model), so the place is given back.
 *
 * Auth: service token only.
 */
export async function POST(request: NextRequest) {
  try {
    requireServiceToken(request);
    const body = await request.json().catch(() => null);
    const renew = readReplyNames(body?.renew ?? []);
    const ended = readReplyNames(body?.ended ?? []);
    if (!body || typeof body !== 'object' || !renew || !ended) return NextResponse.json({ error: 'Invalid request data' }, { status: 400 });
    await renewPlaces(renew);
    await givePlacesBack(ended);
    return NextResponse.json({ status: 'ok' });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    Sentry.captureException(error, { tags: { area: 'reply-limits' } });
    console.error('[ReplyLimits] Could not update reply places:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
