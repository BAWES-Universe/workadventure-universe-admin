import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { requireServiceToken } from '@/lib/service-tokens';
import { ownerAskingThrough } from '@/lib/brick-make';
import { claimReadyAsks } from '@/lib/provider-apps/asks';

export const runtime = 'nodejs';

/**
 * POST /api/bots/:id/apps/ready-asks/claim { userId }  ->  { apps: [{ key, name }] }
 * The Apps the owner of Brick :id asked for that a super admin has since set up, and that nobody has told them about yet. Each one is leased
 * in the same step (10 minutes), so two Bricks answering at once never both take it. The Brick calls /confirm once the note really went out (only then is it
 * told for good), or /release when it did not; a lease nobody answers ends by itself and the ask is offered again. At most 5.
 * Only for the owner of Brick :id (`userId` is their game uuid or email); anyone else, a guest, an unknown person or a room bot gets { apps: [] }.
 *
 * Auth: service token only.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    const body = (await request.json().catch(() => null)) as { userId?: unknown } | null;
    const userId = typeof body?.userId === 'string' ? body.userId.trim() : '';
    if (!userId) return NextResponse.json({ error: 'userId is required' }, { status: 400 });
    const ownerId = await ownerAskingThrough(id, userId);
    return NextResponse.json({ apps: ownerId ? await claimReadyAsks(ownerId) : [] });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    Sentry.captureException(error, { tags: { area: 'apps' } });
    console.error('[Apps] Claiming ready asks failed:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
