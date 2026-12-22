import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { answerInvite } from '@/lib/brick-people';
import { bodyOf, peopleRoute } from '@/lib/brick-people-api';
import { corsHeaders } from '@/lib/cors';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/** POST /api/bricks/:id/invite { join }: the person asked to join answers, Join or Not now. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return peopleRoute(request, async (userId) => {
    const { join } = await bodyOf(request, z.object({ join: z.boolean() }).strict());
    await answerInvite(id, userId, join);
  });
}
