import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { requireServiceToken } from '@/lib/service-tokens';
import { claimCheck, putBackCheck, readSkillFile, stillWanted, takeVerdict } from '@/lib/brick-skills';

export const runtime = 'nodejs';

const id = z.string().min(1).max(64);
const held = { id, lease: z.string().uuid() };

const bodySchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('claim') }).strict(),
  z.object({ action: z.literal('wanted'), ...held }).strict(),
  z.object({ action: z.literal('verdict'), ...held, ok: z.boolean(), reason: z.string().max(2000) }).strict(),
  z.object({ action: z.literal('put_back'), ...held, broke: z.boolean() }).strict(),
  z.object({ action: z.literal('read'), botId: id, name: z.string().min(1).max(64), path: z.string().min(1).max(300).optional() }).strict(),
]);

/**
 * POST /api/bricks/skills (service token only): the bot server's side of skills. `claim` hands out at most one draft to check on the
 * Brick's own AI, `wanted` asks before each part whether to go on, `verdict` says what the check found, and `read` gives the Brick one file of a skill that is on.
 */
export async function POST(request: NextRequest) {
  try {
    requireServiceToken(request);
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data', details: parsed.error.issues }, { status: 400 });
    const body = parsed.data;
    switch (body.action) {
      case 'claim':
        return NextResponse.json({ check: await claimCheck() });
      case 'wanted':
        return NextResponse.json({ wanted: await stillWanted(body.id, body.lease) });
      case 'verdict':
        return NextResponse.json({ ok: await takeVerdict(body.id, body.lease, body.ok, body.reason) });
      case 'put_back':
        await putBackCheck(body.id, body.lease, body.broke);
        return NextResponse.json({ ok: true });
      default: {
        const file = await readSkillFile(body.botId, body.name, body.path);
        return file ? NextResponse.json(file) : NextResponse.json({ error: 'No such skill or file' }, { status: 404 });
      }
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Unauthorized')) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    Sentry.captureException(error, { tags: { area: 'bricks' } });
    console.error('Error with a Brick skill:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
