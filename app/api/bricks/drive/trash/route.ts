import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { corsHeaders } from '@/lib/cors';
import { listTrash, purgeTrash, restoreFile } from '@/lib/drive-trash';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/** GET /api/bricks/drive/trash - the person's deleted files of the last 30 days. */
export async function GET(request: NextRequest) {
  try {
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    return brickJson(request, { files: await listTrash(owner.userId) });
  } catch (error) {
    return failed(request, error);
  }
}

/** POST /api/bricks/drive/trash { action: 'restore' | 'remove', id } - puts one back with its Brick, or removes it for good. */
export async function POST(request: NextRequest) {
  try {
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    const body = (await request.json().catch(() => null)) as { action?: unknown; id?: unknown } | null;
    if (!body || typeof body.id !== 'string' || (body.action !== 'restore' && body.action !== 'remove')) return brickJson(request, { error: 'Invalid request' }, 400);
    const done = body.action === 'restore' ? await restoreFile(owner.userId, body.id) : (await purgeTrash({ id: body.id, ownerId: owner.userId })) > 0;
    if (!done) return brickJson(request, { error: 'File not found' }, 404);
    return brickJson(request, { files: await listTrash(owner.userId) });
  } catch (error) {
    return failed(request, error);
  }
}

function failed(request: NextRequest, error: unknown) {
  Sentry.captureException(error, { tags: { area: 'drive' } });
  console.error('[Drive] Request failed:', error instanceof Error ? error.message : 'unknown error');
  return brickJson(request, { error: 'Internal server error' }, 500);
}
