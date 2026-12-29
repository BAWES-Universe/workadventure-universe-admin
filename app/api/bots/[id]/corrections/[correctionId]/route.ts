import { NextRequest, NextResponse } from 'next/server';
import { requireServiceToken } from '@/lib/service-tokens';
import { forgetCorrectionThroughBrick } from '@/lib/brick-corrections';
import { correctionsBotFailed } from '@/lib/brick-corrections-api';

export const runtime = 'nodejs';

/** DELETE /api/bots/:id/corrections/:correctionId?userId=... - the owner asked their Brick to forget it. Auth: service token only. */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string; correctionId: string }> }) {
  try {
    requireServiceToken(request);
    const { id, correctionId } = await params;
    const userId = request.nextUrl.searchParams.get('userId')?.trim();
    if (!userId) return NextResponse.json({ error: 'userId is required' }, { status: 400 });
    const forgotten = await forgetCorrectionThroughBrick(id, userId, correctionId);
    if (forgotten === null) return NextResponse.json({ error: 'Brick not found' }, { status: 404 });
    return NextResponse.json({ forgotten });
  } catch (error) {
    return correctionsBotFailed(error);
  }
}
