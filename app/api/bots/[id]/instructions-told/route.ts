import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { requireServiceToken } from '@/lib/service-tokens';
import { instructionsTold } from '@/lib/brick-members';

export const runtime = 'nodejs';

const bodySchema = z.object({ userId: z.string().trim().min(1).max(320), at: z.string().datetime() }).strict();

/**
 * POST /api/bots/:id/instructions-told  { userId, at }
 * The bot server said the line about changed instructions (`note` on POST /api/bots/:id/access) to this person: not again.
 *
 * Auth: service token only.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const { id } = await params;
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
    const { userId, at } = parsed.data;
    const person = await prisma.user.findFirst({ where: userId.includes('@') ? { email: userId } : { uuid: userId }, select: { id: true } });
    if (person) await instructionsTold(id, person.id, new Date(at));
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    Sentry.captureException(error, { tags: { area: 'brick-people' } });
    console.error('Error noting a Brick line as said:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
