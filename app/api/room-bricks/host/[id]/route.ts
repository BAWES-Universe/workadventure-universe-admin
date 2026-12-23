import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { corsHeaders } from '@/lib/cors';
import { answerVisit } from '@/lib/room-brick-host';
import { roomBrickFailure } from '@/lib/room-brick-api';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

const bodySchema = z.object({ roomUrl: z.string().trim().min(1).max(2000), yes: z.boolean() }).strict();

/**
 * POST /api/room-bricks/host/:id  { roomUrl, yes }
 * The answer of the world the person is in to a visiting room Brick (`:id` is the visiting record, from `hosting` in
 * GET /api/room-bricks): yes lets it in; no turns the ask down, or sends a visitor home. Only someone who manages Bricks
 * in that room; 404 for anyone else and where that world was never asked.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const person = await brickOwner(request);
    if (person.response) return person.response;
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return brickJson(request, { error: 'Invalid input data', details: parsed.error.issues }, 400);
    if (!(await answerVisit(person.userId, id, parsed.data.roomUrl, parsed.data.yes))) return brickJson(request, { error: 'Brick not found' }, 404);
    return brickJson(request, { state: parsed.data.yes ? 'yes' : 'no' });
  } catch (error) {
    return roomBrickFailure(request, error);
  }
}
