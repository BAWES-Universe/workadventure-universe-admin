import * as Sentry from '@sentry/nextjs';
import { NextRequest, NextResponse } from 'next/server';
import { linkWasTakenBack } from '@/lib/artifact-service';

export const runtime = 'nodejs';

/** A proof is short: anything longer is not read as one. */
const MAX_BODY_BYTES = 500;

/** The body as text, or nothing once it runs past the limit. Counted as it is read: a chunked request states no length. */
async function shortBody(request: NextRequest): Promise<string> {
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let read = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    read += value.byteLength;
    if (read > MAX_BODY_BYTES) {
      await reader.cancel();
      return '';
    }
    chunks.push(value);
  }
}

const answer = (takenBack: boolean, status = 200) => NextResponse.json({ takenBack }, { status, headers: { 'Cache-Control': 'no-store' } });

/**
 * POST /api/artifacts/:id/taken-back
 * The shared page asks this when a link no longer opens, from a browser that opened it before. No sign-in: the proof that
 * page was given (lib/artifact-seen) is what lets it hear yes. Anything else, including a wrong proof, hears no.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const text = await shortBody(request);
    let seen: unknown;
    try {
      seen = (JSON.parse(text) as { seen?: unknown } | null)?.seen;
    } catch {
      seen = undefined;
    }
    return answer(await linkWasTakenBack(id, seen));
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'artifacts', route: 'POST /api/artifacts/:id/taken-back' } });
    console.error('Error in POST /api/artifacts/:id/taken-back:', error instanceof Error ? error.message : 'unknown');
    return answer(false, 500);
  }
}
