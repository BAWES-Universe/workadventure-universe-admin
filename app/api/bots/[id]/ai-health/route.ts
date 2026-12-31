import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requireServiceToken } from '@/lib/service-tokens';
import { recordReply } from '@/lib/ai-key-health';
import { reportFailure } from '@/lib/report-failure';

/**
 * POST /api/bots/:id/ai-health { ok: boolean, rejected?: boolean, status?: number, providerId?: string, model?: string, assignment?: number }
 * The bot server tells Orbit how a reply went when it was sent through a bot's own AI key (`source: "own-key"` in
 * /api/bots/:id/ai-credentials). `status` is what the provider answered with, if it did; lib/ai-key-health.ts decides what
 * counts against the key (a 401 or a missing model at once, a 402 or 403 only when a check of the key agrees, other
 * availability errors two in a row, and a 400 never) (#374). Which key it is
 * comes from the bot, never from the request, so a report can only ever count against the key the bot runs on. A report also says which key
 * and model the reply was sent on (`providerId`, `model`): one for a key the bot has since left is dropped, and a Brick's run of refused replies is
 * changed only by a report that names the key AND the model it is on now (a model alone could be the same model on another key the Brick moved
 * to), so a late report never counts against what the bot moved to. `assignment` is the number of the Brick's choice of key and model the reply
 * went out on (served with its credentials, `assignment`): when it is sent it must be the Brick's number now, so a reply that began before the
 * Brick moved away and back is not the new choice's. A report with no `providerId` or no `model` (a reply served to someone else on a model a
 * lend narrowed, or an older bot server) counts for the key's health only.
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
    const { ok, rejected, status, providerId, model, assignment, sentModel, keyVersion } = body as { ok: boolean; rejected?: unknown; status?: unknown; providerId?: unknown; model?: unknown; assignment?: unknown; sentModel?: unknown; keyVersion?: unknown };
    const httpStatus = typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
    // Where the reply went out is text of a key id's and a model's size, or it is not there: a malformed one is refused, never counted unchecked
    if ((providerId !== undefined && (typeof providerId !== 'string' || providerId.length === 0 || providerId.length > 100)) || (model !== undefined && (typeof model !== 'string' || model.length === 0 || model.length > 255))) {
      return NextResponse.json({ error: 'Expected providerId and model as short text' }, { status: 400 });
    }
    if (sentModel !== undefined && (typeof sentModel !== 'string' || sentModel.length === 0 || sentModel.length > 255)) {
      return NextResponse.json({ error: 'Expected sentModel as short text' }, { status: 400 });
    }
    if (keyVersion !== undefined && (typeof keyVersion !== 'string' || keyVersion.length === 0 || keyVersion.length > 64)) {
      return NextResponse.json({ error: 'Expected keyVersion as short text' }, { status: 400 });
    }
    if (assignment !== undefined && (typeof assignment !== 'number' || !Number.isInteger(assignment) || assignment < 0 || assignment > 2_000_000_000)) {
      return NextResponse.json({ error: 'Expected assignment as a whole number' }, { status: 400 });
    }
    const bot = await prisma.bot.findUnique({ where: { id }, select: { aiProviderRef: true } });
    if (!bot?.aiProviderRef) return new NextResponse(null, { status: 204 });
    // Sent on another key than the bot is on now. Either a member's own key, which they chose for their chats with it
    // (lib/brick-own-key.ts) and whose health the report counts for, or the bot moved while the reply was on its way,
    // and the report says nothing about the new key
    if (providerId !== undefined && providerId !== bot.aiProviderRef) {
      if (await prisma.brickMember.findFirst({ where: { botId: id, state: 'joined', aiKeyId: providerId }, select: { userId: true } })) {
        // Which model and which version of their key, so a refused model is marked and not served to them again. No Brick is
        // named: the holder's own run of refused replies is about the holder's key
        const sent = { sentModel: typeof sentModel === 'string' ? sentModel : undefined, keyVersion: typeof keyVersion === 'string' ? keyVersion : undefined };
        void Promise.resolve(recordReply(providerId, ok ? { ok: true } : { ok: false, rejected: rejected === true, status: httpStatus }, undefined, undefined, undefined, sent)).catch((error: unknown) => {
          console.error('[BotAi] Health report failed:', error instanceof Error ? error.message : 'unknown');
          reportFailure('api/bots/[id]/ai-health', '[BotAi] Health report failed (a member’s own key)', error);
        });
      }
      return new NextResponse(null, { status: 204 });
    }
    // A model with no key named is a model on whatever key the Brick is on now, which may not be the key the reply went out on: it places
    // nothing, so the report counts for the key's health only (a report that names the key was matched to the Brick's key above)
    const sentOn = typeof model === 'string' && typeof providerId === 'string' ? model : undefined;
    const choice = sentOn !== undefined && typeof assignment === 'number' ? assignment : undefined;
    // Like `model`, it means nothing without the key it was sent on
    const asked = typeof sentModel === 'string' && typeof providerId === 'string' ? sentModel : undefined;
    void Promise.resolve(recordReply(bot.aiProviderRef, ok ? { ok: true } : { ok: false, rejected: rejected === true, status: httpStatus }, id, sentOn, choice, { sentModel: asked, keyVersion: typeof keyVersion === 'string' && typeof providerId === 'string' ? keyVersion : undefined })).catch(
      (error: unknown) => {
        console.error('[BotAi] Health report failed:', error instanceof Error ? error.message : 'unknown');
        reportFailure('api/bots/[id]/ai-health', '[BotAi] Health report failed (recording how a reply went)', error);
      },
    );
    return new NextResponse(null, { status: 204 });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    console.error('[BotAi] Health report failed:', error instanceof Error ? error.message : 'unknown');
    reportFailure('api/bots/[id]/ai-health', '[BotAi] Health report failed', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
