import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { corsHeaders } from '@/lib/cors';
import { clearableNow, leftoversSize, queueLeftovers, removeCopies } from '@/lib/drive';
import { emptyTrash } from '@/lib/drive-trash';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/** GET /api/bricks/drive/clear - what "Free up space" can take away: deleted files, building leftovers and extra copies. */
export async function GET(request: NextRequest) {
  try {
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    const [now, leftovers] = await Promise.all([clearableNow(owner.userId), leftoversSize(owner.userId)]);
    return brickJson(request, { ...now, leftovers });
  } catch (error) {
    return failed(request, error);
  }
}

/**
 * POST /api/bricks/drive/clear { trash?, leftovers?, copies? } - clears what is ticked. Deleted files and leftovers go for
 * good; leftovers the next time each computer is on (none is turned on for this; `waiting` names those Bricks). Extra copies
 * only move to Deleted files, so their links in chat keep working and they still take room, unless `trash` is ticked with them.
 * The screen says so before the tap ("Move copies to Deleted files").
 */
export async function POST(request: NextRequest) {
  try {
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    const body = (await request.json().catch(() => null)) as { trash?: unknown; leftovers?: unknown; copies?: unknown } | null;
    if (!body || ![body.trash, body.leftovers, body.copies].includes(true)) return brickJson(request, { error: 'Nothing chosen' }, 400);
    if (body.copies === true) await removeCopies(owner.userId);
    if (body.trash === true) await emptyTrash(owner.userId);
    const waiting = body.leftovers === true ? await queueLeftovers(owner.userId) : [];
    return brickJson(request, { cleared: true, waiting });
  } catch (error) {
    return failed(request, error);
  }
}

function failed(request: NextRequest, error: unknown) {
  Sentry.captureException(error, { tags: { area: 'drive' } });
  console.error('[Drive] Request failed:', error instanceof Error ? error.message : 'unknown error');
  return brickJson(request, { error: 'Internal server error' }, 500);
}
