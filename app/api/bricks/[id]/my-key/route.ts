import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { setMyKey } from '@/lib/brick-members';
import { bodyOf, peopleRoute } from '@/lib/brick-people-api';
import { corsHeaders } from '@/lib/cors';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * POST /api/bricks/:id/my-key { keyId }
 * Someone a Brick is shared with picks what their own chats with it use: an AI key of theirs, or with null the usual.
 * Answers with who is in it, as the People page reads it.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return peopleRoute(request, async (userId) => {
    const { keyId } = await bodyOf(request, z.object({ keyId: z.string().min(1).max(50).nullable() }).strict());
    return setMyKey(id, userId, keyId);
  });
}
