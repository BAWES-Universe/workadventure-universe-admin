import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireServiceToken } from '@/lib/service-tokens';
import { overnightThroughBrick, startOvernight, stopOvernight } from '@/lib/overnight';
import { itemsFailed, itemsRefused } from '@/lib/brick-item-api';

export const runtime = 'nodejs';

const bodySchema = z.object({ userId: z.string().trim().min(1).max(320), on: z.boolean(), timeZone: z.string().max(64).nullish() }).strict();

/**
 * "Go over our chats at night" (universe-ux #135), as the bot server sends it for the owner of Brick :id, in their own chat
 * with it. For anyone else the answer is the same as for a Brick that does not exist.
 *
 * GET  /api/bots/:id/overnight?userId=...         { on }
 * POST /api/bots/:id/overnight { userId, on, timeZone? }   { on }
 *
 * Auth: service token only.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    const userId = request.nextUrl.searchParams.get('userId')?.trim();
    if (!userId) return NextResponse.json({ error: 'userId is required' }, { status: 400 });
    const found = await overnightThroughBrick(id, userId);
    return found ? NextResponse.json({ on: found.on }) : NextResponse.json({ error: 'Brick not found' }, { status: 404 });
  } catch (error) {
    return itemsFailed(error, 'Reading overnight');
  }
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid request data' }, { status: 400 });
    const { userId, on, timeZone } = parsed.data;
    if (on) {
      const started = await startOvernight(id, userId, timeZone);
      return started.ok ? NextResponse.json({ on: true }) : itemsRefused(started);
    }
    const found = await overnightThroughBrick(id, userId);
    if (!found) return NextResponse.json({ error: 'Brick not found' }, { status: 404 });
    await stopOvernight(found.ownerId, id);
    return NextResponse.json({ on: false });
  } catch (error) {
    return itemsFailed(error, 'Setting overnight');
  }
}
