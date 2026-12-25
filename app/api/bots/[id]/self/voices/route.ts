import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { requireServiceToken } from '@/lib/service-tokens';
import { ownerAskingThrough } from '@/lib/brick-make';
import { voicesToOffer } from '@/lib/brick-voice';

export const runtime = 'nodejs';

const body = z.object({
  userId: z.string().trim().min(1),
  language: z.string().trim().regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/).optional(),
  wish: z.string().trim().max(200).optional(),
});

/**
 * POST /api/bots/:id/self/voices
 * The voices a person's own Brick can offer when they ask it to sound different: at most six of the company's own voices where
 * it already speaks. Body: { userId, language?, wish? } (a body, so their words are in no address a log keeps). Only when
 * `userId` is the owner of Brick :id; otherwise 404, as for a Brick that does not exist.
 *
 *   200 { voice: { name, language, expression, on }, canPick, languageListed, currentSpeaks?, voices: [{ voiceId, name, description, languages }] }
 *
 * Auth: service token only.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    const parsed = body.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data', details: parsed.error.issues }, { status: 400 });
    const ownerId = await ownerAskingThrough(id, parsed.data.userId);
    if (!ownerId) return NextResponse.json({ error: 'Brick not found' }, { status: 404 });
    const answer = await voicesToOffer(id, ownerId, parsed.data);
    return answer.ok ? NextResponse.json(answer.offer) : NextResponse.json({ error: answer.error }, { status: answer.status });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    Sentry.captureException(error, { tags: { area: 'bricks' } });
    console.error('[Bricks] Listing voices to offer failed:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
