import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { candidates, invite, peopleView } from '@/lib/brick-members';
import { bodyOf, partSchema, peopleRoute } from '@/lib/brick-people-api';
import { corsHeaders } from '@/lib/cors';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * GET /api/bricks/:id/people
 * Who is in a Brick, for someone in it or asked to join it. With `?add=1` (and `q` to look for a name), who someone who
 * runs it could add: friends and people in their universes.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return peopleRoute(request, (userId) =>
    request.nextUrl.searchParams.get('add')
      ? candidates(id, userId, (request.nextUrl.searchParams.get('q') ?? '').slice(0, 100))
      : peopleView(id, userId),
  );
}

const invitation = z
  .object({
    people: z.array(z.object({ uuid: z.string().min(1).max(100), part: partSchema }).strict()).max(50).default([]),
    universeId: z.string().min(1).max(100).optional(),
  })
  .strict()
  .refine((value) => value.people.length > 0 || value.universeId, { message: 'Pick someone to add' });

/** POST /api/bricks/:id/people: someone who runs it adds people, or everyone in one of their universes. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return peopleRoute(request, async (userId) => {
    const body = await bodyOf(request, invitation);
    await invite(id, userId, { people: body.people ?? [], universeId: body.universeId });
    return peopleView(id, userId);
  });
}
