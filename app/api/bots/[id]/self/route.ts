import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { requireServiceToken } from '@/lib/service-tokens';
import { changeItself, readSelf, selfChangeSchema } from '@/lib/brick-self';

export const runtime = 'nodejs';

const noStore = { 'Cache-Control': 'private, no-store' };

function failure(error: unknown) {
  if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  Sentry.captureMessage('Brick self-edit failed', { level: 'error', tags: { area: 'bricks' } });
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}

/** The bot server checks the current values before preparing an Undo card. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    const userId = request.nextUrl.searchParams.get('userId')?.trim();
    if (!userId) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
    const current = await readSelf(id, userId);
    if (!current) return NextResponse.json({ error: 'Brick not found' }, { status: 404 });
    return NextResponse.json(current, { headers: noStore });
  } catch (error) {
    return failure(error);
  }
}

/**
 * POST /api/bots/:id/self
 * A person asks their Brick, in their own chat with it, to change its name, look or personality. Body:
 * { userId, expected, name?, characterTextureId?, personality?: { mode: 'add' | 'replace', text } }. Only when `userId` is the owner of
 * Brick :id; for anyone else, and for a room bot, the answer is the same as for a Brick that does not exist.
 *
 *   200 { changed: { name?, characterTextureId?, chatInstructions? } }  each as { before, after }; empty when nothing differed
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
    return answer.ok ? NextResponse.json({ changed: answer.changed }, { headers: noStore }) : NextResponse.json({ error: answer.error }, { status: answer.status });
  } catch (error) {
    return failure(error);
  }
}
