import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { requireServiceToken } from '@/lib/service-tokens';
import { claimLessonWork, mayGoOn, offerFor, putBack, takeAnswer, told } from '@/lib/brick-lessons';

export const runtime = 'nodejs';

const id = z.string().min(1).max(64);
const test = { botId: id, lessonId: id, lease: z.string().uuid() };

const bodySchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('claim') }).strict(),
  z.object({ action: z.literal('check'), ...test, begun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal('put_back'), ...test, broke: z.boolean() }).strict(),
  z.object({ action: z.literal('answer'), ...test, round: z.enum(['before', 'after']), id: z.number().int().min(1).max(100), answer: z.string().max(4000) }).strict(),
  z.object({ action: z.literal('told'), botId: id, lessonId: id }).strict(),
  z.object({ action: z.literal('offer'), botId: id, userId: id, used: z.array(z.enum(['web', 'table'])).min(1).max(2) }).strict(),
]);

/**
 * POST /api/bricks/lessons (service token only): the bot server's side of Brick schools (approved item 43).
 * `claim` hands out at most one test to run and the results still to be said; `check` before each model call; `answer` saves one answer,
 * and with the last one marks both rounds and keeps the lesson only if the score went up; `offer` is the once-only offer in the owner's chat.
 */
export async function POST(request: NextRequest) {
  try {
    requireServiceToken(request);
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data', details: parsed.error.issues }, { status: 400 });
    const body = parsed.data;
    switch (body.action) {
      case 'claim':
        return NextResponse.json(await claimLessonWork());
      case 'check':
        return NextResponse.json({ ok: await mayGoOn(body.botId, body.lessonId, body.lease, body.begun) });
      case 'put_back':
        await putBack(body.botId, body.lessonId, body.lease, body.broke);
        return NextResponse.json({ ok: true });
      case 'answer':
        return NextResponse.json({ ok: await takeAnswer(body.botId, body.lessonId, body.lease, body.round, body.id, body.answer) });
      case 'told':
        await told(body.botId, body.lessonId);
        return NextResponse.json({ ok: true });
      default:
        return NextResponse.json({ offer: await offerFor(body.botId, body.userId, body.used) });
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Unauthorized')) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    Sentry.captureException(error, { tags: { area: 'bricks' } });
    console.error('Error with a Brick lesson:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
