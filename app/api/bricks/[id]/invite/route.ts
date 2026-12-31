import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { answerHandOver, answerInvite } from '@/lib/brick-members';
import { bodyOf, partSchema, peopleRoute } from '@/lib/brick-people-api';
import { corsHeaders } from '@/lib/cors';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

const answerSchema = z
  .object({ join: z.boolean(), part: partSchema.optional(), handOver: z.literal(true).optional() })
  .strict()
  .refine((answer) => !answer.join || answer.handOver || answer.part, { message: 'Say which part the invitation showed' });

/**
 * POST /api/bricks/:id/invite { join, part?, handOver? }
 * The person asked answers, Join or Not now. `part` is the one their invitation showed: 409 `changed` when it is another
 * by now. `handOver` answers the holder's question whether they take the Brick over.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return peopleRoute(request, async (userId) => {
    const { join, part, handOver } = await bodyOf(request, answerSchema);
    if (handOver) await answerHandOver(id, userId, join);
    else await answerInvite(id, userId, join, part);
  });
}
