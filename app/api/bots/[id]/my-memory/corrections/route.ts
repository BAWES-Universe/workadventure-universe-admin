import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { corsHeaders } from '@/lib/cors';
import { learnSchema, listCorrections, setLearning } from '@/lib/brick-corrections';
import { memoryJson, myMemoryAuth } from '@/lib/my-memory-api';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

function failed(request: NextRequest, error: unknown) {
  Sentry.captureException(error, { tags: { area: 'brick-corrections' } });
  console.error('[Corrections] Request failed:', error instanceof Error ? error.name : 'unknown');
  return memoryJson(request, { error: 'Internal server error' }, 500);
}

/** GET /api/bots/:id/my-memory/corrections - how the signed-in owner likes things done, newest first, and whether the Brick learns. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const auth = await myMemoryAuth(request, id);
    if (auth.response) return auth.response;
    const list = await listCorrections(id, auth.who.userId);
    return list ? memoryJson(request, list) : memoryJson(request, { error: 'Brick not found' }, 404);
  } catch (error) {
    return failed(request, error);
  }
}

/** PATCH /api/bots/:id/my-memory/corrections { learn } - "Learn from corrections". */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const auth = await myMemoryAuth(request, id);
    if (auth.response) return auth.response;
    const parsed = learnSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return memoryJson(request, { error: 'Invalid request data' }, 400);
    if (!(await setLearning(id, auth.who.userId, parsed.data.learn))) return memoryJson(request, { error: 'Brick not found' }, 404);
    return memoryJson(request, { learn: parsed.data.learn });
  } catch (error) {
    return failed(request, error);
  }
}
