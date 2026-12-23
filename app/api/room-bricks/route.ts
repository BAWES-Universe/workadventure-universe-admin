import { NextRequest, NextResponse } from 'next/server';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { corsHeaders } from '@/lib/cors';
import { listRoomBricks } from '@/lib/room-brick-visit';
import { listHosting } from '@/lib/room-brick-host';
import { roomBrickFailure, roomUrlOf } from '@/lib/room-brick-api';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * GET /api/room-bricks?roomUrl=
 * The room bots the person may take to another place (those they manage now), for their Bricks list: each with its home,
 * whether the room they are in is its own, how much is written for this place, what the world here has said and who has it
 * out; and, for someone who manages Bricks here, `hosting`: who asks to visit and who is visiting. A signed-in person only.
 */
export async function GET(request: NextRequest) {
  try {
    const person = await brickOwner(request);
    if (person.response) return person.response;
    const roomUrl = roomUrlOf(request);
    const [mine, hosting] = await Promise.all([listRoomBricks(person.userId, roomUrl), listHosting(person.userId, roomUrl)]);
    return brickJson(request, { ...mine, hosting });
  } catch (error) {
    return roomBrickFailure(request, error);
  }
}
