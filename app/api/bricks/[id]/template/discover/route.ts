import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { corsHeaders } from '@/lib/cors';
import { DiscoverError, discoverInputSchema } from '@/lib/discover';
import { readTemplateDiscover, setTemplateDiscover } from '@/lib/brick-templates';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * GET /api/bricks/:id/template/discover
 * Where a Brick's template stands on Discover: { discover: { on, state, version, reason, shelf } }. Only its owner: for anyone else, a room
 * bot, a Brick that waits deleted or one that was never shared as a template, "not found".
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    const discover = await readTemplateDiscover(id, owner.userId);
    if (!discover) return brickJson(request, { error: 'Template not found' }, 404);
    return brickJson(request, { discover });
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'bricks' } });
    console.error('Error reading a template on Discover:', error);
    return brickJson(request, { error: 'Internal server error' }, 500);
  }
}

/**
 * PUT /api/bricks/:id/template/discover  { on?, shelf?, second?, tags? }
 * The owner's "On Discover" setting and shelf for the Brick's template. `shelf` is "auto" (Universe chooses), "none" (New only) or a shelf id.
 * Turning it on sends nothing anywhere: the version shared with everyone now becomes a candidate and waits as Checking. Sharing a new
 * version takes the old listing off at once.
 */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    const parsed = discoverInputSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return brickJson(request, { error: 'Invalid input data', details: z.treeifyError(parsed.error) }, 400);
    const discover = await setTemplateDiscover(id, owner.userId, parsed.data);
    if (!discover) return brickJson(request, { error: 'Template not found' }, 404);
    return brickJson(request, { discover });
  } catch (error) {
    if (error instanceof DiscoverError) return brickJson(request, { error: error.message, code: error.code }, error.status);
    Sentry.captureException(error, { tags: { area: 'bricks' } });
    console.error('Error setting a template on Discover:', error);
    return brickJson(request, { error: 'Internal server error' }, 500);
  }
}
