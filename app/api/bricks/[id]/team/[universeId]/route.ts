import { NextRequest, NextResponse } from 'next/server';
import { peopleView, removeTeam } from '@/lib/brick-members';
import { peopleRoute } from '@/lib/brick-people-api';
import { corsHeaders } from '@/lib/cors';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/** DELETE /api/bricks/:id/team/:universeId: someone who runs it stops sharing it with everyone in that universe. */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string; universeId: string }> }) {
  const { id, universeId } = await params;
  return peopleRoute(request, async (userId) => {
    await removeTeam(id, userId, universeId);
    return peopleView(id, userId).catch(() => ({ ok: true }));
  });
}
