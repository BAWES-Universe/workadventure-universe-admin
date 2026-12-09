import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requireServiceToken } from '@/lib/service-tokens';
import { recordReply } from '@/lib/ai-key-health';

/**
 * POST /api/bots/:id/ai-health { ok: boolean, rejected?: boolean, status?: number, providerId?: string, model?: string }
 * The bot server tells Orbit how a reply went when it was sent through a bot's own AI key (`source: "own-key"` in
 * /api/bots/:id/ai-credentials). `status` is what the provider answered with, if it did; lib/ai-key-health.ts decides what
 * counts against the key (a rejection, no credit or a missing model at once, other availability errors two in a row,
 * and a 400 never) (#374). Which key it is
 * comes from the bot, never from the request, so a report can only ever count against the key the bot runs on. A report also says which key
 * and model the reply was sent on (`providerId`, `model`): one for a key the bot has since left is dropped, and a Brick's run of refused replies is
 * changed only by a report that names the model it is on now, so a late report never counts against what the bot moved to. A report with no
 * `model` (a reply served to someone else on a model a lend narrowed, or an older bot server) counts for the key's health only.
 *
 * Auth: service token only. Answers 204 whatever happens to the key, so a report never slows or breaks a reply: the report
 * is recorded after the answer, since a missing model has Orbit ask the provider for another one, which takes a while.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    const body: unknown = await request.json().catch(() => null);
    if (typeof body !== 'object' || body === null || typeof (body as { ok?: unknown }).ok !== 'boolean') {
      return NextResponse.json({ error: 'Expected { ok: boolean }' }, { status: 400 });
    }
    const { ok, rejected, status, providerId, model } = body as { ok: boolean; rejected?: unknown; status?: unknown; providerId?: unknown; model?: unknown };
    const httpStatus = typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
    // Where the reply went out is text of a key id's and a model's size, or it is not there: a malformed one is refused, never counted unchecked
    if ((providerId !== undefined && (typeof providerId !== 'string' || providerId.length === 0 || providerId.length > 100)) || (model !== undefined && (typeof model !== 'string' || model.length === 0 || model.length > 255))) {
      return NextResponse.json({ error: 'Expected providerId and model as short text' }, { status: 400 });
    }
    const bot = await prisma.bot.findUnique({ where: { id }, select: { aiProviderRef: true } });
    if (!bot?.aiProviderRef) return new NextResponse(null, { status: 204 });
    // Sent on another key than the bot is on now: it moved while the reply was on its way, and the report says nothing about the new key
    if (providerId !== undefined && providerId !== bot.aiProviderRef) return new NextResponse(null, { status: 204 });
    const sentOn = typeof model === 'string' ? model : undefined;
    void Promise.resolve(recordReply(bot.aiProviderRef, ok ? { ok: true } : { ok: false, rejected: rejected === true, status: httpStatus }, id, sentOn)).catch(
      (error: unknown) => {
        console.error('[BotAi] Health report failed:', error instanceof Error ? error.message : 'unknown');
      },
    );
    return new NextResponse(null, { status: 204 });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    console.error('[BotAi] Health report failed:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
