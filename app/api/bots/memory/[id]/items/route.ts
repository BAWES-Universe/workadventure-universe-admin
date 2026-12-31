import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { requireServiceToken } from '@/lib/service-tokens';
import { corsHeaders } from '@/lib/cors';
import { adoptEmailRows, forgetItemKey } from '@/lib/bot-memory-person';
import { MEMORY_ITEM_KINDS } from '@/lib/bot-memory-items';
import { storedPlayerId } from '@/lib/player-id';
import { reportFailure } from '@/lib/report-failure';

export const runtime = 'nodejs';

const bodySchema = z
  .object({
    userUuid: z.string().min(1).max(255),
    itemKey: z.string().regex(/^[0-9a-f]{32}$/),
    kind: z.enum(MEMORY_ITEM_KINDS),
    /** When the person asked (milliseconds), when the bot server had to retry the report. Taken as sent, but never later than now. */
    at: z.number().int().positive().optional(),
  })
  .strict();

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * POST /api/bots/memory/:botId/items
 * The bot server tells Orbit a person made the bot forget one thing in the chat ("forget that"), by the key of what it
 * said (game #2003, the same key as lib/bot-memory-items.ts). The key is kept as forgotten and a saved row that holds
 * it loses it. The bot server may hold a thing Orbit has not saved yet, so a row is not needed. Nothing else is read or
 * written, and there is no list here: a person's list is theirs, through /api/bots/:id/my-memory.
 *
 * Auth: BOT_SERVICE_TOKEN only.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id: botId } = await params;
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid request data', details: parsed.error.issues }, { status: 400, headers: corsHeaders(request) });
    const now = Date.now();
    const at = parsed.data.at === undefined ? undefined : new Date(Math.min(now, parsed.data.at));
    const failed = (error: unknown) => {
      console.error('Error moving earlier memory to the saved id:', error instanceof Error ? error.message : 'unknown');
      reportFailure('api/bots/memory/[id]/items', 'Error moving earlier memory to the saved id', error);
    };
    let unmoved: unknown;
    await adoptEmailRows(botId).catch((error: unknown) => (unmoved = error));
    // Kept even where the rows could not move, so nothing puts the thing back before the bot server says it again
    await forgetItemKey(botId, storedPlayerId(parsed.data.userUuid), parsed.data.itemKey, parsed.data.kind, at);
    // Then refused, so the bot server does say it again
    if (unmoved) throw unmoved;
    // Again, now that the Forget is there: a row the release before #505 wrote in between is moved and loses the thing too.
    // The Forget is kept by now, so a failure here never reports it as not done: the next move takes the thing out
    await adoptEmailRows(botId).catch(failed);
    return NextResponse.json({ forgotten: true }, { headers: corsHeaders(request) });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: corsHeaders(request) });
    }
    Sentry.captureException(error, { tags: { area: 'bot-memory' } });
    console.error('Error saving that a thing was forgotten:', error instanceof Error ? error.message : 'unknown error');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500, headers: corsHeaders(request) });
  }
}
