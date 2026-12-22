import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { leaveBrick } from '@/lib/brick-people';
import { bodyOf, peopleRoute } from '@/lib/brick-people-api';
import { corsHeaders } from '@/lib/cors';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * POST /api/bricks/:id/leave { handTo? }
 * The person leaves the Brick. When they are its holder it is handed on: to `handTo` (someone in it), else to whoever has
 * run it longest; 409 `needs_successor` when nobody else runs it and nobody was named.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return peopleRoute(request, async (userId) => {
    const { handTo } = await bodyOf(request, z.object({ handTo: z.string().min(1).max(100).nullish() }).strict());
    await leaveBrick(id, userId, handTo);
  });
}
