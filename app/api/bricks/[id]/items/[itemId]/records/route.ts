import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { changeCheckRecord, checkPage, tapSchema } from '@/lib/brick-check-actions';
import { corsHeaders } from '@/lib/cors';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string; itemId: string }> };

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/** One owner's screen and the menu under a delivered message. No identity from a request body. */
export async function GET(request: NextRequest, { params }: Context) {
  try {
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    const { id, itemId } = await params;
    const result = await checkPage(owner.userId, id, itemId);
    return result.ok ? brickJson(request, { records: result.records }) : brickJson(request, { error: result.error }, result.status);
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'brick-items' } });
    return brickJson(request, { error: 'Internal server error' }, 500);
  }
}

export async function PATCH(request: NextRequest, { params }: Context) {
  try {
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    const input = tapSchema.safeParse(await request.json().catch(() => null));
    if (!input.success) return brickJson(request, { error: 'Invalid input data' }, 400);
    const { id, itemId } = await params;
    const result = await changeCheckRecord({ via: 'tap', userId: owner.userId, botId: id }, itemId, input.data);
    return result.ok ? brickJson(request, { record: result.record }) : brickJson(request, { error: result.error }, result.status);
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'brick-items' } });
    return brickJson(request, { error: 'Internal server error' }, 500);
  }
}
