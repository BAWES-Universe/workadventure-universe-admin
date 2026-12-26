import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { changePart, peopleView, removePerson } from '@/lib/brick-members';
import { bodyOf, partSchema, peopleRoute } from '@/lib/brick-people-api';
import { corsHeaders } from '@/lib/cors';

export const runtime = 'nodejs';

type Params = { params: Promise<{ id: string; uuid: string }> };

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/** PATCH /api/bricks/:id/people/:uuid { part }: someone who runs it changes another person's part. */
export async function PATCH(request: NextRequest, { params }: Params) {
  const { id, uuid } = await params;
  return peopleRoute(request, async (userId) => {
    const { part } = await bodyOf(request, z.object({ part: partSchema }).strict());
    await changePart(id, userId, uuid, part);
    return peopleView(id, userId);
  });
}

/** DELETE /api/bricks/:id/people/:uuid: someone who runs it removes a person, or takes back their invitation. */
export async function DELETE(request: NextRequest, { params }: Params) {
  const { id, uuid } = await params;
  return peopleRoute(request, async (userId) => {
    await removePerson(id, userId, uuid);
    // Someone who just took themselves out is in it no longer: there is no list to give them
    return peopleView(id, userId).catch(() => ({ ok: true }));
  });
}
