import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { corsHeaders } from '@/lib/cors';
import { setWakeMax, setWakePace, wakeChangeSchema, wakePaceSchema, wakePaces } from '@/lib/brick-wake';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * GET /api/bricks/:id/wake/:itemId
 * The paces the owner can pick for this watch and what each takes of their usage now: { pace, paces: [{ pace, use }] }.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string; itemId: string }> }) {
  try {
    const { id, itemId } = await params;
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    const answer = await wakePaces(owner.userId, id, itemId);
    return answer.ok ? brickJson(request, { pace: answer.pace, paces: answer.paces }) : brickJson(request, { error: answer.error }, answer.status);
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'brick-wake' } });
    console.error('Error reading how often a watch can look:', error instanceof Error ? error.message : 'unknown');
    return brickJson(request, { error: 'Internal server error' }, 500);
  }
}

/**
 * PATCH /api/bricks/:id/wake/:itemId   { maxPerDay } or { pace?, days?, search?, looksFor? }
 * The signed-in owner changes the most times a day an App may wake their Brick, or how often and when it looks. Answers
 * { item }. Disconnect is the item's own Delete (/api/bricks/:id/items/:itemId).
 */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string; itemId: string }> }) {
  try {
    const { id, itemId } = await params;
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    const body = await request.json().catch(() => null);
    const max = wakeChangeSchema.safeParse(body);
    const pace = wakePaceSchema.safeParse(body);
    if (!max.success && !pace.success) return brickJson(request, { error: 'Invalid input data', details: max.error.issues }, 400);
    const answer = max.success ? await setWakeMax(owner.userId, id, itemId, max.data.maxPerDay) : await setWakePace(owner.userId, id, itemId, pace.data!);
    if (answer.ok) return brickJson(request, { item: answer.item });
    const { error, code, limit } = answer as { error: string; code?: string; limit?: number };
    return brickJson(request, { error, ...(code ? { code } : {}), ...(limit !== undefined ? { limit } : {}) }, answer.status);
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'brick-wake' } });
    console.error('Error changing what wakes a Brick:', error instanceof Error ? error.message : 'unknown');
    return brickJson(request, { error: 'Internal server error' }, 500);
  }
}
