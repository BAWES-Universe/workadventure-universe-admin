import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { visitDraftSource } from '@/lib/room-brick-visit';
import { requireServiceToken } from '@/lib/service-tokens';

export const runtime = 'nodejs';

const bodySchema = z.object({ brickId: z.string().min(1).max(200), userUuid: z.string().min(1).max(200), roomUrl: z.string().trim().min(1).max(2000) }).strict();

/**
 * POST /api/room-bricks/draft-source  { brickId, userUuid, roomUrl }
 * For the bot server, to draft what a room Brick may tell people in another place ("Ask to draft"): its home instructions,
 * the place's name and the visiting record the reply is booked on. Only when `userUuid` may take the Brick out; 404
 * otherwise, at home, or where there is no such place. Nothing is saved: the person keeps a draft with PUT :id/setup.
 *
 * Auth: service token only.
 */
export async function POST(request: NextRequest) {
  try {
    requireServiceToken(request);
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
    const { brickId, userUuid, roomUrl } = parsed.data;
    const person = await prisma.user.findFirst({ where: { OR: [{ uuid: userUuid }, { email: userUuid }, { id: userUuid }] }, select: { id: true } });
    const source = person ? await visitDraftSource(brickId, person.id, roomUrl) : null;
    if (!source?.ok) return NextResponse.json({ error: 'Brick not found' }, { status: 404 });
    const { recordId, name, place, instructions } = source;
    return NextResponse.json({ recordId, name, place, instructions });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    Sentry.captureException(error, { tags: { area: 'bricks' } });
    console.error('[Bricks] The source of a visit draft failed:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
