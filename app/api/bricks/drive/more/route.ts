import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { corsHeaders } from '@/lib/cors';
import { askForMore } from '@/lib/meter-requests';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/** POST /api/bricks/drive/more - "Get more": asks a super admin for more Drive space. Nothing is charged or given by asking. */
export async function POST(request: NextRequest) {
  try {
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    await askForMore(owner.userId, new Date(), 'storage');
    return brickJson(request, { asked: true });
  } catch (error) {
    return failed(request, error);
  }
}

function failed(request: NextRequest, error: unknown) {
  Sentry.captureException(error, { tags: { area: 'drive' } });
  console.error('[Drive] Request failed:', error instanceof Error ? error.message : 'unknown error');
  return brickJson(request, { error: 'Internal server error' }, 500);
}
