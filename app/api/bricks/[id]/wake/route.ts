import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { corsHeaders } from '@/lib/cors';
import { createWake, newWakeSchema, wakeApps, type WakeRefused } from '@/lib/brick-wake';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

const refused = (request: NextRequest, answer: WakeRefused) =>
  brickJson(request, { error: answer.error, ...(answer.code ? { code: answer.code } : {}), ...(answer.limit !== undefined ? { limit: answer.limit } : {}) }, answer.status);

function failed(request: NextRequest, error: unknown) {
  Sentry.captureException(error, { tags: { area: 'brick-wake' } });
  console.error('Error with what wakes a Brick:', error instanceof Error ? error.message : 'unknown');
  return brickJson(request, { error: 'Internal server error' }, 500);
}

/**
 * GET /api/bricks/:id/wake
 * For the signed-in owner (approved item 44): the Brick's Apps and what each can honestly do to wake it, with what the Brick
 * may do in that App while nobody is there. Answers { apps: [{ serverId, name, delivery: direct | scheduled | unavailable,
 * event, eventName, may: [{ heading, setting, stricter }] }], shortestRepeat }.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    const answer = await wakeApps(owner.userId, id);
    return answer.ok ? brickJson(request, { apps: answer.apps, shortestRepeat: answer.shortestRepeat }) : refused(request, answer);
  } catch (error) {
    return failed(request, error);
  }
}

/**
 * POST /api/bricks/:id/wake   { serverId, event, words, maxPerDay?, cadence?, timeZone }
 * "Keep watch". For an App that tells at once: `event` and `maxPerDay` (the owner's own number, no default). For one that is
 * checked: `event: null` and `cadence` (daily or every). Nothing about what the Brick may do is changed. Answers { item }.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    const parsed = newWakeSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return brickJson(request, { error: 'Invalid input data', details: parsed.error.issues }, 400);
    const answer = await createWake(owner.userId, id, parsed.data);
    return answer.ok ? brickJson(request, { item: answer.item }) : refused(request, answer);
  } catch (error) {
    return failed(request, error);
  }
}
