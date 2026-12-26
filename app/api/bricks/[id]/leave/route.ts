import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { keepHolding, leaveBrick } from '@/lib/brick-members';
import { bodyOf, peopleRoute } from '@/lib/brick-people-api';
import { corsHeaders } from '@/lib/cors';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * POST /api/bricks/:id/leave { handTo?, holder?, ask? }
 * The person leaves the Brick. When they are its holder it is handed on: to `handTo` (someone in it), else to whoever has
 * run it longest; 409 `needs_successor` when nobody else runs it and nobody was named. A `handTo` who only uses it is asked
 * first: the answer names them as `asked` and the holder stays until they say yes. `holder` is what the card took the
 * person for, and `ask` whether it said `handTo` is asked first: 409 `changed` when that is no longer so.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return peopleRoute(request, async (userId) => {
    const { handTo, holder, ask } = await bodyOf(request, z.object({ handTo: z.string().min(1).max(100).nullish(), holder: z.boolean().optional(), ask: z.boolean().optional() }).strict());
    const { asked } = await leaveBrick(id, userId, handTo, holder, ask);
    return { ok: true, asked };
  });
}

/** DELETE /api/bricks/:id/leave: the holder stays after all, and takes the question back. */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return peopleRoute(request, (userId) => keepHolding(id, userId));
}
