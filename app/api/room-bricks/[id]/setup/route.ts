import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { corsHeaders } from '@/lib/cors';
import { readVisitText, saveVisitText } from '@/lib/room-brick-visit';
import { roomBrickFailure, roomBrickRefusal, roomUrlOf } from '@/lib/room-brick-api';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

// 8,000 characters is the usual ceiling for a bot's instructions (ChatGPT's GPT builder stops there)
const bodySchema = z.object({ roomUrl: z.string().trim().min(1).max(2000), text: z.string().max(8000) }).strict();

/**
 * GET /api/room-bricks/:id/setup?roomUrl=
 * What this room's Brick knows in the place the person is in: the text written for it, empty when none. Only someone who
 * may take it out; for anyone else there is no such Brick. Its home instructions are never part of this.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const person = await brickOwner(request);
    if (person.response) return person.response;
    const roomUrl = roomUrlOf(request);
    if (!roomUrl) return brickJson(request, { error: 'Invalid input data' }, 400);
    const answer = await readVisitText(id, person.userId, roomUrl);
    return answer.ok ? brickJson(request, { place: answer.place, text: answer.text }) : roomBrickRefusal(request, answer);
  } catch (error) {
    return roomBrickFailure(request, error);
  }
}

/** PUT /api/room-bricks/:id/setup  { roomUrl, text } — write what it may tell people there ("Use this"). */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const person = await brickOwner(request);
    if (person.response) return person.response;
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return brickJson(request, { error: 'Invalid input data', details: parsed.error.issues }, 400);
    const answer = await saveVisitText(id, person.userId, parsed.data.roomUrl, parsed.data.text);
    return answer.ok ? brickJson(request, { place: answer.place, text: answer.text }) : roomBrickRefusal(request, answer);
  } catch (error) {
    return roomBrickFailure(request, error);
  }
}
