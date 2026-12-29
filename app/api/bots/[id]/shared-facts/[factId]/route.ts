import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { requireServiceToken } from '@/lib/service-tokens';
import { forgetFactThroughBrick } from '@/lib/shared-facts';

export const runtime = 'nodejs';

/**
 * DELETE /api/bots/:id/shared-facts/:factId?userId=...  { forgotten }
 * The owner asked their Brick, in their own chat with it, to forget a saved fact. Owner only, as the read is.
 *
 * Auth: service token only.
 */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string; factId: string }> }) {
  try {
    requireServiceToken(request);
    const { id, factId } = await params;
    const userId = request.nextUrl.searchParams.get('userId')?.trim();
    if (!userId) return NextResponse.json({ error: 'userId is required' }, { status: 400 });
    const forgotten = await forgetFactThroughBrick(id, userId, factId);
    if (forgotten === null) return NextResponse.json({ error: 'Brick not found' }, { status: 404 });
    return NextResponse.json({ forgotten });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    Sentry.captureException(error, { tags: { area: 'shared-facts' } });
    console.error('[SharedFacts] Forget through a Brick failed:', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
