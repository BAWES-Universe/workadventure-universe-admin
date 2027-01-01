import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { requireServiceToken } from '@/lib/service-tokens';
import { factsForBrick } from '@/lib/shared-facts';

export const runtime = 'nodejs';

/**
 * GET /api/bots/:id/shared-facts?userId=...
 *   { facts: [{ id, text }], startedFrom? }
 * What Brick :id may know when it talks to its owner (`userId` is their game uuid or email). For anyone else, and for a
 * room bot, the answer is the same as for a Brick that does not exist. There is no route that writes one: only the
 * person's own tap does (/api/me/shared-facts).
 *
 * Auth: service token only.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    const userId = request.nextUrl.searchParams.get('userId')?.trim();
    if (!userId) return NextResponse.json({ error: 'userId is required' }, { status: 400 });
    const answer = await factsForBrick(id, userId);
    if (!answer) return NextResponse.json({ error: 'Brick not found' }, { status: 404 });
    return NextResponse.json(answer, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    Sentry.captureException(error, { tags: { area: 'shared-facts' } });
    console.error('[SharedFacts] Read for a Brick failed:', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
