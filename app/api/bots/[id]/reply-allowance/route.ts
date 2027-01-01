import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { requireServiceToken } from '@/lib/service-tokens';
import { ReplyAllowanceError, checkReplyAllowance } from '@/lib/reply-limits';

/**
 * POST /api/bots/:id/reply-allowance
 * May this person get one more reply from this bot now (game #1159)? Asked by the bot server before each reply.
 * Body: { userId: their WorkAdventure uuid or email, isGuest: boolean, source: "universe-ai" | "provider" | "own-key", greeting?: boolean,
 * replyId?: string }. `replyId` names the reply about to be made: an allowed one holds its place in the limits until its usage is reported
 * with the same id, it is given back, or it is no longer renewed (POST /api/bots/reply-places).
 * `greeting` (game #1669): the bot is about to greet someone on its own. It is turned down once only the replies kept for text are
 * left, and a greeting that is turned down is not remembered as someone running out.
 * Response: { allowed: true }, or { allowed: false, limit, resetsAt, who } for the fixed card. See lib/reply-limits.ts.
 *
 * Auth: service token only.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Invalid request data' }, { status: 400 });
    return NextResponse.json(await checkReplyAllowance(id, body));
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (error instanceof ReplyAllowanceError) return NextResponse.json({ error: error.message }, { status: error.status });
    Sentry.captureException(error, { tags: { area: 'reply-limits' } });
    console.error('[ReplyLimits] Check failed:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
