import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { requireServiceToken } from '@/lib/service-tokens';
import { keepTeamRoom, teamRoom } from '@/lib/brick-team-room';

export const runtime = 'nodejs';

/** A Matrix room id: `!` then anything without spaces (newer room versions have no server part). */
const roomId = z.string().regex(/^!\S{1,254}$/);
const keptSchema = z.object({ roomId, replaces: roomId.nullish() }).strict();

function failed(error: unknown, what: string) {
  if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  Sentry.captureException(error, { tags: { area: 'brick-people' } });
  console.error(`[Bricks] ${what} failed:`, error instanceof Error ? error.message : 'unknown');
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}

const notFound = () => NextResponse.json({ error: 'Brick not found' }, { status: 404 });

/**
 * GET /api/bots/:id/team-chat
 * The Brick's team chat (`roomId`, null before there is one) and who may be in it now.
 *
 * Auth: service token only.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    const room = await teamRoom(id);
    return room ? NextResponse.json(room) : notFound();
  } catch (error) {
    return failed(error, 'Reading a team chat');
  }
}

/**
 * PUT /api/bots/:id/team-chat
 * Keeps the room the bot server made: `{ roomId, replaces? }`. Answers the room that is the team chat now, which is another
 * one when a room was already kept.
 *
 * Auth: service token only.
 */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    const parsed = keptSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data', details: parsed.error.issues }, { status: 400 });
    const kept = await keepTeamRoom(id, parsed.data.roomId, parsed.data.replaces ?? null);
    return kept ? NextResponse.json(kept) : notFound();
  } catch (error) {
    return failed(error, 'Keeping a team chat');
  }
}
