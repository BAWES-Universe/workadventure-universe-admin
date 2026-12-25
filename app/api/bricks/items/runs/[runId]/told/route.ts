import { NextRequest, NextResponse } from 'next/server';
import { requireServiceToken } from '@/lib/service-tokens';
import { markTold, toldSchema } from '@/lib/brick-items';
import { itemsFailed } from '@/lib/brick-item-api';

export const runtime = 'nodejs';

/**
 * POST /api/bricks/items/runs/:runId/told
 * The bot server told the person about a row of failures (the run's report said `tellPerson`, game #2002). Call it only once the
 * tell went through: a tell that failed is not marked, so the next failure of the item asks for it again. Body (optional):
 * { eventId }, the message that told them, so "Everything Brick did" can open the chat there. Answers { told }.
 * Auth: service token only.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ runId: string }> }) {
  try {
    requireServiceToken(request);
    const { runId } = await params;
    // A bot server from before the message was named sends no body, or an empty one
    const body = toldSchema.safeParse(await request.json().catch(() => ({})));
    // A body that names the message wrongly is refused before anything is marked, so it can be sent again with the link
    if (!body.success) return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
    const answer = await markTold(runId, body.data.eventId);
    if (!answer.ok) return NextResponse.json({ error: answer.error }, { status: answer.status });
    return NextResponse.json({ told: answer.told });
  } catch (error) {
    return itemsFailed(error, 'Keeping that the person was told');
  }
}
