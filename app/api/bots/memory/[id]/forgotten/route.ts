import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { requireServiceToken } from '@/lib/service-tokens';
import { corsHeaders } from '@/lib/cors';
import { acknowledgeForgets, FORGET_REPORT_MAX } from '@/lib/bot-privacy';
import { ITEM_FORGET_BATCH, acknowledgeItemForgets, adoptEmailRows } from '@/lib/bot-memory-person';

export const runtime = 'nodejs';

/**
 * The bot server sends every row it was told of in one go, and one person may be a row under each id they are known by, so this
 * is far above what one bot is told at once. A report that is turned down leaves those people's saves waiting.
 */

const ids = z.array(z.string().min(1).max(100)).max(FORGET_REPORT_MAX);
// Things forgotten come in batches of up to ITEM_FORGET_BATCH, and a whole batch is acknowledged in one report
const itemIds = z.array(z.string().min(1).max(100)).max(ITEM_FORGET_BATCH);
// `ids` are Forgets of a whole person (#435), `itemIds` things one person forgot (game #2003): either, or both
// `items` is `itemIds` with the `at` of each notice it acts on: a thing forgotten again after that moment is not marked dropped by it
const items = z.array(z.object({ id: z.string().min(1).max(100), at: z.number().int().nonnegative() }).strict()).max(ITEM_FORGET_BATCH);
const bodySchema = z
  .object({ ids: ids.optional(), itemIds: itemIds.optional(), items: items.optional() })
  .strict()
  .refine((body) => (body.ids?.length ?? 0) + (body.itemIds?.length ?? 0) + (body.items?.length ?? 0) > 0, { message: 'ids, itemIds or items required' });

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * POST /api/bots/memory/:botId/forgotten
 * Hide bot conversations (#435, #493): the bot server reports the Forgets it has dropped from what it holds in memory.
 * Body: { ids: string[] }, the row ids it was sent in the `forget` part of a privacy answer or a memory save.
 * For things one person forgot: { items: [{ id, at }] } with the `at` it was sent (or `itemIds`, without it: a Forget said again meanwhile is then marked dropped too).
 *
 * Orbit keeps a Forget, and keeps skipping that person in memory saves, until this report, however long Orbit was out
 * of reach in between. Only then is the row removed. Ids that are gone already, or belong to another bot, are ignored.
 *
 * Auth: BOT_SERVICE_TOKEN only. The deployment admin token cannot report one.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);

    const { id: botId } = await params;
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid request data', details: parsed.error.issues }, { status: 400, headers: corsHeaders(request) });
    }

    // What the release before #505 wrote under an email since goes while its Forget still waits: moved in after the report, it
    // would be back. Where this fails the bot server reports again
    if (parsed.data.ids?.length) await adoptEmailRows(botId);
    const acknowledged = await acknowledgeForgets(botId, parsed.data.ids ?? []);
    // The answer stays what it was for a report that names no thing, so an older bot server reads it as before
    if (!parsed.data.itemIds && !parsed.data.items) return NextResponse.json({ acknowledged }, { headers: corsHeaders(request) });
    const itemsAcknowledged = await acknowledgeItemForgets(botId, parsed.data.itemIds ?? [], parsed.data.items ?? []);
    return NextResponse.json({ acknowledged, itemsAcknowledged }, { headers: corsHeaders(request) });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: corsHeaders(request) });
    }
    Sentry.captureException(error, { tags: { area: 'bot-privacy' } });
    console.error('Error saving that a Forget was dropped:', error instanceof Error ? error.message : 'unknown error');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500, headers: corsHeaders(request) });
  }
}
