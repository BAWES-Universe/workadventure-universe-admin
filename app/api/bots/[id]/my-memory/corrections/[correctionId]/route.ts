import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { corsHeaders } from '@/lib/cors';
import { editCorrection, editCorrectionSchema, forgetCorrection } from '@/lib/brick-corrections';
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

/** PATCH /api/bots/:id/my-memory/corrections/:correctionId { text } - the owner changes one. */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string; correctionId: string }> }) {
  try {
    const { id, correctionId } = await params;
    const auth = await myMemoryAuth(request, id);
    if (auth.response) return auth.response;
    const parsed = editCorrectionSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return memoryJson(request, { error: 'Invalid request data' }, 400);
    const edited = await editCorrection(id, auth.who.userId, correctionId, parsed.data.text);
    if ('refused' in edited) return memoryJson(request, { error: edited.refused }, { secret: 422, known: 409, gone: 404 }[edited.refused]);
    return memoryJson(request, edited);
  } catch (error) {
    return failed(request, error);
  }
}

/** DELETE /api/bots/:id/my-memory/corrections/:correctionId - Forget, or Undo. */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string; correctionId: string }> }) {
  try {
    const { id, correctionId } = await params;
    const auth = await myMemoryAuth(request, id);
    if (auth.response) return auth.response;
    if (!(await forgetCorrection(id, auth.who.userId, correctionId))) return memoryJson(request, { error: 'Not found' }, 404);
    return memoryJson(request, { forgotten: true });
  } catch (error) {
    return failed(request, error);
  }
}
