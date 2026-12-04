import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { requireServiceToken } from '@/lib/service-tokens';
import { ownerAskingThrough } from '@/lib/brick-make';
import { releaseReadyAsks } from '@/lib/provider-apps/asks';

export const runtime = 'nodejs';

/**
 * POST /api/bots/:id/apps/ready-asks/release { userId, keys }  ->  { released: number }
 * Gives back Apps a claim took when the note did not get out (the lease is cleared), so the next reply says it at once. Only that person's own asks, only for the
 * owner of Brick :id; anyone else changes nothing ({ released: 0 }).
 *
 * Auth: service token only.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    const body = (await request.json().catch(() => null)) as { userId?: unknown; keys?: unknown } | null;
    const userId = typeof body?.userId === 'string' ? body.userId.trim() : '';
    if (!userId || !Array.isArray(body?.keys)) return NextResponse.json({ error: 'userId and keys are required' }, { status: 400 });
    const ownerId = await ownerAskingThrough(id, userId);
    const keys = (body.keys as unknown[]).filter((key): key is string => typeof key === 'string');
    return NextResponse.json({ released: ownerId ? await releaseReadyAsks(ownerId, keys) : 0 });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    Sentry.captureException(error, { tags: { area: 'apps' } });
    console.error('[Apps] Releasing ready asks failed:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
