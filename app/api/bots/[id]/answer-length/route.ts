import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { requireServiceToken } from '@/lib/service-tokens';
import { changeAnswerLengthFromChat, chatAnswerLengthSchema } from '@/lib/brick-answer-length';

export const runtime = 'nodejs';

/**
 * POST /api/bots/:id/answer-length
 * The owner of Brick :id tells it in chat how much to say ("details when it's about travel"), or takes that back.
 * Body: { userId, set: { length: 'match' | 'short' | 'full', topic? }, ref? }, { userId, undo: { from, to } } or
 * { userId, receiptOf: ref }.
 *
 *   200 { before, after }                 set: the setting as it was and as it is now ({ length, topics })
 *   200 { receipt }                       what the save named `ref` did (kept a day), or null
 *   200 { state: 'undone' | 'changed' }   undo: put back, or left alone because it was changed again since
 *   404                                   not their Brick
 *
 * Auth: service token only.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    const parsed = chatAnswerLengthSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data', details: parsed.error.issues }, { status: 400 });
    const answer = await changeAnswerLengthFromChat(id, parsed.data);
    return answer ? NextResponse.json(answer) : NextResponse.json({ error: 'Brick not found' }, { status: 404 });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    Sentry.captureException(error, { tags: { area: 'bricks' } });
    console.error('[Bricks] Answer length from a chat failed:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
