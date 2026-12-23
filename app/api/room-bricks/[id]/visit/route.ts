import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { corsHeaders } from '@/lib/cors';
import { endRoomBrickVisit, startRoomBrickVisit } from '@/lib/room-brick-visit';
import { roomBrickFailure, roomBrickRefusal } from '@/lib/room-brick-api';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

const bodySchema = z.object({ roomUrl: z.string().trim().min(1).max(2000) }).strict();

/**
 * POST /api/room-bricks/:id/visit  { roomUrl }
 * Take a room's Brick along to the room the person is in. It keeps working at home. Where the world there has not said yes
 * yet, this asks it and answers `{ state: 'asked' }`. 404 when they may not take it out;
 * 409 with `reason`: `off`, `not_taken`, `at_home`, or `out` (someone else has it: `by` names them); 429 with `reason`:
 * `wait` (this world said no; `retryAt`) or `too_many` (the day's asks are sent).
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const person = await brickOwner(request);
    if (person.response) return person.response;
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return brickJson(request, { error: 'Invalid input data', details: parsed.error.issues }, 400);
    const answer = await startRoomBrickVisit(id, person.userId, parsed.data.roomUrl);
    return answer.ok ? brickJson(request, { state: answer.state, place: answer.place, recordId: answer.recordId }) : roomBrickRefusal(request, answer);
  } catch (error) {
    return roomBrickFailure(request, error);
  }
}

/** DELETE /api/room-bricks/:id/visit — "End visit", for anyone who may take it out, whoever did. */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const person = await brickOwner(request);
    if (person.response) return person.response;
    if (!(await endRoomBrickVisit(id, person.userId))) return brickJson(request, { error: 'Brick not found' }, 404);
    return brickJson(request, { state: 'none' });
  } catch (error) {
    return roomBrickFailure(request, error);
  }
}
