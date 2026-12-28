import { NextRequest, NextResponse } from 'next/server';
import { requireServiceToken } from '@/lib/service-tokens';
import { correctionsForBrick, saveCorrection, saveCorrectionSchema } from '@/lib/brick-corrections';
import { correctionsBotFailed } from '@/lib/brick-corrections-api';

export const runtime = 'nodejs';

/**
 * GET /api/bots/:id/corrections?userId=...
 *   { learn, items: [{ id, text, saidAt }], dropped: [saidAt] }
 * How the owner of Brick :id likes things done, for their own direct chat with it. For anyone else, and for a room bot,
 * the answer is the same as for a Brick that does not exist. Auth: service token only.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    const userId = request.nextUrl.searchParams.get('userId')?.trim();
    if (!userId) return NextResponse.json({ error: 'userId is required' }, { status: 400 });
    const answer = await correctionsForBrick(id, userId);
    if (!answer) return NextResponse.json({ error: 'Brick not found' }, { status: 404 });
    return NextResponse.json(answer, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return correctionsBotFailed(error);
  }
}

/**
 * POST /api/bots/:id/corrections { userId, text, saidAt, replaces? }
 * The Brick keeps one with its answer to its owner. 409 `off` when they switched learning off, 422 `secret` for something
 * that looks like a password or a key. Auth: service token only.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    const parsed = saveCorrectionSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid request data' }, { status: 400 });
    const saved = await saveCorrection(id, parsed.data);
    if (!saved) return NextResponse.json({ error: 'Brick not found' }, { status: 404 });
    if ('refused' in saved) return NextResponse.json({ error: saved.refused }, { status: saved.refused === 'secret' ? 422 : 409 });
    return NextResponse.json(saved);
  } catch (error) {
    return correctionsBotFailed(error);
  }
}
