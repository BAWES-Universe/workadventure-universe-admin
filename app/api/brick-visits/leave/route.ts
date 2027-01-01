import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { requireServiceToken } from '@/lib/service-tokens';
import { leaveVisit } from '@/lib/brick-visit';

export const runtime = 'nodejs';

const bodySchema = z.object({ botId: z.string().trim().min(1).max(64), askerUuid: z.string().trim().min(1).max(255) }).strict();

/**
 * POST /api/brick-visits/leave  { botId, askerUuid }
 * A visiting Brick leaves the map because its owner asked it by talking to end its visit (game #2005). The bot server
 * names who asked from its own session or chat, never from the model. Answers `{ left: true, place }` or
 * `{ left: false, reason: 'not_visiting' | 'not_allowed' }`.
 *
 * Auth: service token only.
 */
export async function POST(request: NextRequest) {
  try {
    requireServiceToken(request);
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
    return NextResponse.json(await leaveVisit(parsed.data.botId, parsed.data.askerUuid));
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    Sentry.captureException(error, { tags: { area: 'bricks' } });
    console.error('[Bricks] Ending a visit failed:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
