import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { corsHeaders } from '@/lib/cors';
import { itemActionSchema } from '@/lib/brick-items';
import { allowComputerFromScreen, changeFromScreen, readFromScreen } from '@/lib/brick-item-screens';
import { reconcileWake } from '@/lib/brick-wake';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * GET /api/bricks/:id/items/:itemId
 * One goal or task of the signed-in owner, as the screens show it. Anyone else gets the same answer as for one that does not exist.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string; itemId: string }> }) {
  try {
    const { id, itemId } = await params;
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    const answer = await readFromScreen(owner.userId, id, itemId);
    if (answer.ok) return brickJson(request, { item: answer.item });
    return brickJson(request, { error: answer.error }, answer.status);
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'brick-items' } });
    console.error('Error reading a goal or task:', error);
    return brickJson(request, { error: 'Internal server error' }, 500);
  }
}

const tapSchema = itemActionSchema.omit({ userId: true });
const computerSchema = z.object({ action: z.literal('computer'), allowed: z.boolean(), revision: z.number().int().min(0).optional() }).strict();

/**
 * PATCH /api/bricks/:id/items/:itemId   { action: pause | resume | done | reopen | snooze | run | delete, result?, key? (run) }
 * The owner's own tap on their Goals and tasks screen (game #2002): Pause, Resume, Mark done, Reopen, Snooze, Run now, Delete. The same rules as when
 * their Brick does it in chat: every change raises the item's revision, so nothing new starts once it is saved. Changing what it says or
 * when happens in the Brick's chat, in the person's own words (there is no form), so `change` is not taken here.
 * Run now (`run`, with the tap as its own `key`) starts one extra run and answers { item, run: { runId, state, replay } }; the item and its next time are not changed.
 * `{ action: 'computer', allowed, revision }` is the owner's yes (or no) to this one goal or task using the computer: only this tap sets it.
 * A yes names the `revision` they were shown; 409 when it changed since (a no needs none).
 * Answers { item }, or a refusal with a `code` (wrong_state, off, needs_setup, needs_goal, busy, no_room with `until`, runs_a_day with `limit`).
 */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string; itemId: string }> }) {
  try {
    const { id, itemId } = await params;
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    const body = await request.json().catch(() => null);
    const computer = computerSchema.safeParse(body);
    if (computer.success) {
      const allowed = await allowComputerFromScreen(owner.userId, id, itemId, computer.data.allowed, computer.data.revision);
      return allowed.ok ? brickJson(request, { item: allowed.item }) : brickJson(request, { error: allowed.error }, allowed.status);
    }
    const parsed = tapSchema.safeParse(body);
    if (!parsed.success || parsed.data.action === 'change' || parsed.data.change) return brickJson(request, { error: 'Invalid input data', details: parsed.success ? undefined : parsed.error.issues }, 400);
    const answer = await changeFromScreen(owner.userId, id, itemId, parsed.data);
    // A watch on an App stops (or starts) being sent events at once: one tap disconnects it. Should this fail, the next look puts it right
    if (answer.ok && answer.item.wake) await reconcileWake(itemId).catch((error) => console.error('[BrickWake] Could not put a watch in step:', error instanceof Error ? error.message : 'unknown'));
    if (answer.ok) return brickJson(request, { item: answer.item, ...(answer.run ? { run: answer.run } : {}) });
    return brickJson(request, { error: answer.error, ...(answer.code ? { code: answer.code } : {}), ...(answer.until ? { until: answer.until } : {}), ...(answer.limit !== undefined ? { limit: answer.limit } : {}) }, answer.status);
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'brick-items' } });
    console.error('Error changing a goal or task:', error);
    return brickJson(request, { error: 'Internal server error' }, 500);
  }
}
