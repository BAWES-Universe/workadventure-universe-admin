import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { corsHeaders } from '@/lib/cors';
import { driveOverview, driveSearch } from '@/lib/drive';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * GET /api/bricks/drive - the person's Drive: room used, by kind and by Brick, and what is newest.
 * With `q`, the files and Pages with those words in the name, across every Brick.
 */
export async function GET(request: NextRequest) {
  try {
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    const query = new URL(request.url).searchParams.get('q');
    if (query !== null) return brickJson(request, { found: await driveSearch(owner.userId, query) });
    return brickJson(request, await driveOverview(owner.userId));
  } catch (error) {
    return failed(request, error);
  }
}

function failed(request: NextRequest, error: unknown) {
  Sentry.captureException(error, { tags: { area: 'drive' } });
  console.error('[Drive] Request failed:', error instanceof Error ? error.message : 'unknown error');
  return brickJson(request, { error: 'Internal server error' }, 500);
}
