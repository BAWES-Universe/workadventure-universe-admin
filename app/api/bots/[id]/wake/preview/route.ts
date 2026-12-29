import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { requireServiceToken } from '@/lib/service-tokens';
import { ownerAskingThrough } from '@/lib/brick-make';
import { previewWake } from '@/lib/brick-wake';

export const runtime = 'nodejs';

const asked = z
  .object({ userId: z.string().trim().min(1).max(255), serverId: z.string().min(1).max(64), event: z.string().min(1).max(255).nullable(), search: z.string().trim().min(1).max(500).optional() })
  .strict();

/**
 * POST /api/bots/:id/wake/preview   { userId, serverId, event, search? }
 * What the card under the Brick's answer says before anything is set up: how much arrived last week (where it can be
 * counted), the pace the Brick picks and what each pace takes. Sets nothing up. The owner only; service token only.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    const parsed = asked.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data', details: parsed.error.issues }, { status: 400 });
    const { userId, ...input } = parsed.data;
    const ownerId = await ownerAskingThrough(id, userId);
    if (!ownerId) return NextResponse.json({ error: 'Brick not found' }, { status: 404 });
    const answer = await previewWake(ownerId, id, input);
    if (!answer.ok) return NextResponse.json({ error: answer.error, ...(answer.code ? { code: answer.code } : {}) }, { status: answer.status });
    return NextResponse.json(answer.preview);
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    Sentry.captureException(error, { tags: { area: 'brick-wake' } });
    console.error('[BrickWake] Could not say what a watch would do:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
