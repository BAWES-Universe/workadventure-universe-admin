import { NextRequest, NextResponse } from 'next/server';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { corsHeaders } from '@/lib/cors';
import { actionSchema } from '@/lib/brick-teaching/rules';
import { act, Changed } from '@/lib/brick-teaching/service';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    const input = actionSchema.safeParse(await request.json().catch(() => null));
    if (!input.success) return brickJson(request, { error: 'invalid' }, 400);
    const { id } = await params;
    const response = brickJson(request, await act(owner.userId, id, input.data));
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  } catch (error) {
    if (error instanceof Changed) return brickJson(request, { error: 'changed' }, 409);
    // The request may include a teacher's raw edit, so don't forward it to logging or to an error reporter.
    return brickJson(request, { error: 'retry' }, 503);
  }
}
