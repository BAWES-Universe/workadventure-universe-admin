import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { corsHeaders } from '@/lib/cors';
import { setWakeMax, wakeChangeSchema } from '@/lib/brick-wake';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * PATCH /api/bricks/:id/wake/:itemId   { maxPerDay }
 * The signed-in owner changes the most times a day an App may wake their Brick. Answers { item }. Disconnect is the item's
 * own Delete (/api/bricks/:id/items/:itemId).
 */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string; itemId: string }> }) {
  try {
    const { id, itemId } = await params;
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    const parsed = wakeChangeSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return brickJson(request, { error: 'Invalid input data', details: parsed.error.issues }, 400);
    const answer = await setWakeMax(owner.userId, id, itemId, parsed.data.maxPerDay);
    return answer.ok ? brickJson(request, { item: answer.item }) : brickJson(request, { error: answer.error }, answer.status);
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'brick-wake' } });
    console.error('Error changing what wakes a Brick:', error instanceof Error ? error.message : 'unknown');
    return brickJson(request, { error: 'Internal server error' }, 500);
  }
}
