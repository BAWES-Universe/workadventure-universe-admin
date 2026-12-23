import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { ownsBrick } from '@/lib/brick';
import { corsHeaders } from '@/lib/cors';
import { LESSONS_BY, forget, learn, lessonsOf, setLessonsBy, testOf } from '@/lib/brick-lessons';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

const changeSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('learn'), lessonId: z.string().min(1).max(40) }).strict(),
  z.object({ action: z.literal('forget'), lessonId: z.string().min(1).max(40) }).strict(),
  z.object({ action: z.literal('by'), by: z.enum(LESSONS_BY) }).strict(),
]);

/** Only its owner: for anyone else the answer is the same as for a Brick that does not exist. */
async function ownBrick(request: NextRequest, id: string): Promise<NextResponse | null> {
  const owner = await brickOwner(request);
  if (owner.response) return owner.response;
  const brick = await prisma.bot.findUnique({ where: { id }, select: { roomId: true, ownerId: true, deletedAt: true } });
  return brick && ownsBrick(brick, owner.userId) ? null : brickJson(request, { error: 'Brick not found' }, 404);
}

function failed(request: NextRequest, error: unknown) {
  Sentry.captureException(error, { tags: { area: 'bricks' } });
  console.error('Error with a Brick lesson:', error);
  return brickJson(request, { error: 'Internal server error' }, 500);
}

/**
 * GET /api/bricks/:id/lessons           the Skills group: what it learned, what it can learn next, and the by-itself setting
 * GET /api/bricks/:id/lessons?test=:id  "The test": every question, before and after
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const refused = await ownBrick(request, id);
    if (refused) return refused;
    const test = request.nextUrl.searchParams.get('test');
    if (!test) return brickJson(request, await lessonsOf(id));
    const found = await testOf(id, test);
    return found ? brickJson(request, found) : brickJson(request, { error: 'There is no test to show' }, 404);
  } catch (error) {
    return failed(request, error);
  }
}

/** POST /api/bricks/:id/lessons: Learn, Forget, or the setting. Answers with the Skills group as it is now. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const refused = await ownBrick(request, id);
    if (refused) return refused;
    const parsed = changeSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return brickJson(request, { error: 'Invalid input data', details: parsed.error.issues }, 400);
    const change = parsed.data;
    if (change.action === 'by') await setLessonsBy(id, change.by);
    else if (!(await (change.action === 'learn' ? learn : forget)(id, change.lessonId))) return brickJson(request, { error: 'Lesson not found' }, 404);
    return brickJson(request, await lessonsOf(id));
  } catch (error) {
    return failed(request, error);
  }
}
