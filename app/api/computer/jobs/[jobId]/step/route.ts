import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { requireServiceToken } from '@/lib/service-tokens';
import { COMMAND_MOST, GET_MOST_BYTES, handStep, PUT_MOST_BYTES } from '@/lib/computer-hands';
import { STEP_ID } from '@/lib/computer-hands-script';
import { refusalBody } from '@/lib/computer-owner';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const stepId = z.string().regex(STEP_ID);
// Bytes, not characters: the command travels encoded inside one shell argument
const command = z.string().min(1).refine((text) => Buffer.byteLength(text) <= COMMAND_MOST);
const path = z.string().min(1).max(1_000).refine((text) => !text.includes('\0'));
const selector = z.string().min(1).max(1_000);
const across = z.number().min(0).max(1_000);
const does = z.enum(['nothing', 'pays', 'sends', 'deletes', 'submits']).optional();
const approved = z.string().regex(/^[0-9a-f]{64}$/).optional();

const action = z.union([
  z.object({ kind: z.literal('setup') }).strict(),
  z.object({ kind: z.literal('run'), command, background: z.boolean().optional(), timeoutSeconds: z.number().int().positive().optional() }).strict(),
  z.object({ kind: z.literal('check'), of: stepId, waitSeconds: z.number().int().min(0).optional() }).strict(),
  z.object({ kind: z.literal('end'), of: stepId }).strict(),
  z
    .object({
      kind: z.literal('put'),
      path,
      data: z.string().max(Math.ceil(PUT_MOST_BYTES / 3) * 4).regex(/^[A-Za-z0-9+/]*={0,2}$/),
      // One step's part of a larger file: which file, where in it, and with the last part the whole file's checksum
      upload: stepId.optional(),
      offset: z.number().int().min(0).optional(),
      sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    })
    .strict(),
  z.object({ kind: z.literal('get'), path, offset: z.number().int().min(0).optional(), length: z.number().int().positive().max(GET_MOST_BYTES).optional() }).strict(),
  z.object({ kind: z.literal('browser'), action: z.literal('open'), url: z.string().max(2_000).regex(/^(https?|file):\/\//) }).strict(),
  z.object({ kind: z.literal('browser'), action: z.literal('text') }).strict(),
  // `does`: what the model says the press does. `approved`: the mark of the held press the person said yes to. A click names what
  // it presses by a selector or by a point
  z.object({ kind: z.literal('browser'), action: z.literal('click'), selector: selector.optional(), x: across.optional(), y: across.optional(), double: z.boolean().optional(), does, approved }).strict(),
  z.object({ kind: z.literal('browser'), action: z.literal('drag'), x: across, y: across, toX: across, toY: across, does, approved }).strict(),
  z.object({ kind: z.literal('browser'), action: z.literal('key'), key: z.string().min(1).max(20), does, approved }).strict(),
  z.object({ kind: z.literal('browser'), action: z.literal('type'), selector: selector.optional(), text: z.string().max(10_000) }).strict(),
  z.object({ kind: z.literal('browser'), action: z.literal('scroll'), direction: z.enum(['up', 'down', 'left', 'right']).optional(), selector: selector.optional(), x: across.optional(), y: across.optional() }).strict(),
  z.object({ kind: z.literal('browser'), action: z.literal('select'), selector, text: z.string().max(1_000) }).strict(),
  z.object({ kind: z.literal('browser'), action: z.literal('upload'), selector, path, approved }).strict(),
  z.object({ kind: z.literal('browser'), action: z.literal('tabs') }).strict(),
  z.object({ kind: z.literal('browser'), action: z.literal('tab'), tab: z.string().regex(/^[0-9A-Za-z-]{4,64}$/) }).strict(),
  z.object({ kind: z.literal('browser'), action: z.literal('look'), phone: z.boolean().optional() }).strict(),
]);

const bodySchema = z
  .object({
    // The epoch the caller won by claiming the job, and the control generation it last read
    epoch: z.number().int().positive(),
    generation: z.number().int().min(0),
    stepId,
    purpose: z.string().regex(/^[a-z_]{1,20}$/).optional(),
    action,
  })
  .strict();

/**
 * POST /api/computer/jobs/:jobId/step { epoch, generation, stepId, purpose?, action } - one step of a job the Brick does itself on its
 * computer (lib/computer-hands): `setup`, `run` (also in the background), `check` a command, `end` one, `put` (1 MB a step; a larger
 * file in several) or `get` a file, or one action of the `browser`. A step id is run once; asked again it answers how it stands.
 *
 * 200 `{ ok: true, step: { state: running|done|failed|cut|unknown, ... } }`. `unknown`: whether it ran cannot be told, so it is checked
 * on the computer and never simply repeated; a later `check` may settle it. `failed` with `never: true`: nothing of it ran or ever will. 409 `{ ok: false, reason }`: `superseded` (another worker has the job), `control_changed`
 * (the computer changed hands since the generation named), `person_has_it`, `not_running`, `finish_pending`, `starting` (ask again),
 * `reused` (that step id was another step), `no_machine`. Auth: service token only.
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
    // Never the issues: they would carry a command or a file back into logs
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
    const result = await handStep(jobId, parsed.data);
    if (result.ok) return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
    const status = result.reason === 'not_found' ? 404 : result.reason === 'failed' ? 502 : 409;
    return NextResponse.json(refusalBody(result.reason), { status });
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'computer' } });
    console.error('[Computer] A step failed:', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
