import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { requireServiceToken } from '@/lib/service-tokens';
import { changeItself, selfChangeSchema } from '@/lib/brick-self';

export const runtime = 'nodejs';

/**
 * POST /api/bots/:id/self
 * A person asks their Brick, in their own chat with it, to change its name, look, personality or voice. Body:
 * { userId, name?, characterTextureId?, personality?: { mode: 'add' | 'replace', text },
 *   voice?: { voiceId?, language?, expression?, on?: boolean } | { back: true } }. Only when `userId` is the owner of
 * Brick :id; for anyone else, and for a room bot, the answer is the same as for a Brick that does not exist.
 *
 *   200 { changed: { name?, characterTextureId?, chatInstructions?, voice? } }  each as { before, after }; empty when nothing differed
 *   409 / 502 { error }  the voice could not be changed (its company is off or did not answer, or it changed meanwhile)
 *
 * Auth: the bot server's token only (BOT_SERVICE_TOKEN), by design as for everything else a Brick does for a person. The bot
 * server is who sees the chat: it sends the person whose message it is answering, and Orbit checks that they own the Brick.
 * Orbit doesn't see the chat, so it can't ask again. What the token can do here is held narrow: name, look and personality,
 * never what the Brick runs on, who pays, who may use it or its Apps.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    const parsed = selfChangeSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data', details: parsed.error.issues }, { status: 400 });
    const answer = await changeItself(id, parsed.data);
    return answer.ok ? NextResponse.json({ changed: answer.changed }) : NextResponse.json({ error: answer.error }, { status: answer.status });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    Sentry.captureException(error, { tags: { area: 'bricks' } });
    console.error('[Bricks] Changing itself failed:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
