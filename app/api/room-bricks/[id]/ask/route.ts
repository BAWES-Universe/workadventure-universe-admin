import { NextRequest, NextResponse } from 'next/server';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { corsHeaders } from '@/lib/cors';
import { withdrawVisitAsk } from '@/lib/room-brick-visit';
import { roomBrickFailure, roomUrlOf } from '@/lib/room-brick-api';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * DELETE /api/room-bricks/:id/ask?roomUrl=
 * Take back the ask a room's Brick has waiting at the world the person is in, for anyone who may take it out. 404 otherwise.
 */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const person = await brickOwner(request);
    if (person.response) return person.response;
    const roomUrl = roomUrlOf(request);
    if (!roomUrl || !(await withdrawVisitAsk(id, person.userId, roomUrl))) return brickJson(request, { error: 'Brick not found' }, 404);
    return brickJson(request, { state: 'none' });
  } catch (error) {
    return roomBrickFailure(request, error);
  }
}
