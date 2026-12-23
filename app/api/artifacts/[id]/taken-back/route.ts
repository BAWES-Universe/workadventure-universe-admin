import * as Sentry from '@sentry/nextjs';
import { NextRequest, NextResponse } from 'next/server';
import { linkWasTakenBack } from '@/lib/artifact-service';

export const runtime = 'nodejs';

const answer = (takenBack: boolean, status = 200) => NextResponse.json({ takenBack }, { status, headers: { 'Cache-Control': 'no-store' } });

/**
 * POST /api/artifacts/:id/taken-back
 * The shared page asks this when a link no longer opens, from a browser that opened it before. No sign-in: the proof that
 * page was given (lib/artifact-seen) is what lets it hear yes. Anything else, including a wrong proof, hears no.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    // A proof is short: anything longer is not read as one
    const text = Number(request.headers.get('content-length') ?? 0) > 500 ? '' : await request.text();
    let seen: unknown;
    try {
      seen = text.length <= 500 ? (JSON.parse(text) as { seen?: unknown } | null)?.seen : undefined;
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
