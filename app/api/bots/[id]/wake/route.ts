import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { requireServiceToken } from '@/lib/service-tokens';
import { ownerAskingThrough } from '@/lib/brick-make';
import { createWake, newWakeSchema, setWakePace, wakeApps, wakePaceSchema, type WakeRefused } from '@/lib/brick-wake';

export const runtime = 'nodejs';

const userId = z.string().trim().min(1).max(255);
const startSchema = newWakeSchema.extend({ userId });
const changeSchema = z.object({ userId, itemId: z.string().min(1).max(64), change: wakePaceSchema }).strict();

const refused = (answer: WakeRefused) =>
  NextResponse.json({ error: answer.error, ...(answer.code ? { code: answer.code } : {}), ...(answer.limit !== undefined ? { limit: answer.limit } : {}) }, { status: answer.status });

function failed(error: unknown) {
  if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  Sentry.captureException(error, { tags: { area: 'brick-wake' } });
  console.error('[BrickWake] A wake asked for in a chat failed:', error instanceof Error ? error.message : 'unknown');
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}

const notTheirs = () => NextResponse.json({ error: 'Brick not found' }, { status: 404 });

/**
 * GET /api/bots/:id/wake?userId=
 * The owner of Brick :id asks it in chat to watch for something (approved item 44): their Brick's Apps and what each can
 * honestly do to wake it, as GET /api/bricks/:id/wake answers them on the screens. Anyone else: 404. Service token only.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    const asker = userId.safeParse(request.nextUrl.searchParams.get('userId'));
    if (!asker.success) return NextResponse.json({ error: 'userId is required' }, { status: 400 });
    const ownerId = await ownerAskingThrough(id, asker.data);
    if (!ownerId) return notTheirs();
    const answer = await wakeApps(ownerId, id);
    return answer.ok ? NextResponse.json({ apps: answer.apps, shortestRepeat: answer.shortestRepeat }) : refused(answer);
  } catch (error) {
    return failed(error);
  }
}

/**
 * POST /api/bots/:id/wake   { userId, serverId, event, words, title?, does?, maxPerDay?, cadence?, timeZone, pace?, search?, looksFor?, days? }
 * The owner tapped "Start watching" on the card in their chat. The same rules as POST /api/bricks/:id/wake. Service token only.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    const parsed = startSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data', details: parsed.error.issues }, { status: 400 });
    const { userId: asker, ...wake } = parsed.data;
    const ownerId = await ownerAskingThrough(id, asker);
    if (!ownerId) return notTheirs();
    const answer = await createWake(ownerId, id, wake);
    return answer.ok ? NextResponse.json({ item: answer.item }) : refused(answer);
  } catch (error) {
    return failed(error);
  }
}

/**
 * PATCH /api/bots/:id/wake   { userId, itemId, change: { pace?, days?, search?, looksFor? } }
 * The owner tells their Brick how often to look, on which days, or that it missed one (which widens what it looks for).
 * Service token only.
 */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    const parsed = changeSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data', details: parsed.error.issues }, { status: 400 });
    const ownerId = await ownerAskingThrough(id, parsed.data.userId);
    if (!ownerId) return notTheirs();
    const answer = await setWakePace(ownerId, id, parsed.data.itemId, parsed.data.change);
    return answer.ok ? NextResponse.json({ item: answer.item }) : refused(answer);
  } catch (error) {
    return failed(error);
  }
}
