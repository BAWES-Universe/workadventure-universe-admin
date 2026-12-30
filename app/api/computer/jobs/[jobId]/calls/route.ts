import { NextRequest, NextResponse, after } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { requireServiceToken } from '@/lib/service-tokens';
import { authorizeHandsCall } from '@/lib/computer-calls';

export const runtime = 'nodejs';

const bodySchema = z
  .object({
    /** The epoch the caller won by claiming the job. */
    epoch: z.number().int().positive(),
    callId: z.string().min(1).max(80),
    estimateMicros: z.number().int().min(0).max(2_000_000_000),
    payer: z.enum(['universe', 'own-key']),
    /** The provider and route the call will go to ("universe-ai:<providerId>"). Required for a call the platform funds. */
    route: z.string().min(1).max(120).nullable().optional(),
  })
  .strict()
  .refine((body) => body.payer !== 'universe' || (typeof body.route === 'string' && body.route.length > 0), { message: 'A route is required for a call the platform funds', path: ['route'] });

/**
 * POST /api/computer/jobs/:jobId/calls { epoch, callId, estimateMicros, payer, route } - before a model call of a job the Brick does
 * itself: room for this one call is reserved from the person's computer allowance. Answers { ok: true, reservedMicros } or
 * { ok: false, reason: refused | allowance | pool | rule }; `allowance` and `rule` pause the job. The figures of the call go to
 * POST /api/computer/llm/settle with the same jobId and callId. Auth: service token only.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ jobId: string }> }) {
  try {
    requireServiceToken(request);
  } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const { jobId } = await params;
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
    const answer = await authorizeHandsCall({ jobId, ...parsed.data }, undefined, (task) => after(task));
    return NextResponse.json(answer, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'computer' } });
    console.error('[Computer] Could not authorize a model call:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
