import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { MAX_BODY_BYTES, verifyDelivery } from '@/lib/app-events/signature';
import { readEventSecret } from '@/lib/app-events/secret';
import { receiveEvent } from '@/lib/app-events/receive';
import { AccountBusy } from '@/lib/brick-wake';

export const runtime = 'nodejs';

/** The body, or null past the most it may be: read piece by piece, so a huge one is never held whole. */
async function boundedBody(request: NextRequest): Promise<Buffer | null> {
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return null;
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const pieces: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(pieces);
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    pieces.push(value);
  }
}

/**
 * POST /api/apps/events - connected Apps tell Universe something arrived (approved item 44). Public, so nothing is believed
 * until the signature and its time check out (lib/app-events/signature.ts); nothing is written before that, and the answer
 * says only whether it was taken. A repeat, an unknown subscription and a resting watch are answered as taken and do nothing.
 */
export async function POST(request: NextRequest) {
  try {
    const secret = await readEventSecret();
    if (!secret) return new NextResponse(null, { status: 404 });
    const body = await boundedBody(request);
    if (!body) return new NextResponse(null, { status: 413 });
    const id = verifyDelivery({ id: request.headers.get('webhook-id'), timestamp: request.headers.get('webhook-timestamp'), signature: request.headers.get('webhook-signature'), body }, secret);
    if (!id) return new NextResponse(null, { status: 401 });
    let payload: unknown;
    try {
      payload = JSON.parse(body.toString('utf8'));
    } catch {
      return new NextResponse(null, { status: 400 });
    }
    await receiveEvent(id, payload);
    return new NextResponse(null, { status: 204 });
  } catch (error) {
    // Another step for the same account is under way: nothing was taken, and the sender tries again
    if (error instanceof AccountBusy) return new NextResponse(null, { status: 503, headers: { 'retry-after': '5' } });
    // The sender tries again. Nothing of the body is logged
    Sentry.captureException(error, { tags: { area: 'app-events' } });
    console.error('[AppEvents] Could not take an event:', error instanceof Error ? error.name : 'unknown');
    return new NextResponse(null, { status: 500 });
  }
}
