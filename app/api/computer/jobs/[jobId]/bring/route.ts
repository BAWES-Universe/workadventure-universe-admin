import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { requireServiceToken } from '@/lib/service-tokens';
import { bringJobFiles } from '@/lib/computer-broker';
import { refusalBody } from '@/lib/computer-owner';

export const runtime = 'nodejs';

const bodySchema = z
  .object({
    /** The ownership epoch the runner won by claiming the job (a worker that names none is served only while the job has none). */
    epoch: z.number().int().min(0).max(2_000_000_000).nullable().optional(),
    /** One link per file row (row id -> https link) the bot server made a moment ago. Left out: Orbit only says which files are still to copy. */
    links: z.record(z.string().min(1).max(64), z.string().min(1).max(2048)).refine((links) => Object.keys(links).length <= 4, 'too many links').optional(),
  })
  .strict();

/**
 * POST /api/computer/jobs/:jobId/bring { epoch, links? } - the runner brings the chat files this job was started with onto the job's computer (file reading, step 5).
 * Without `links`: `{ ok: true, ready: [{ name, path }], pending: [{ id, name, bytes, store }] }`, the files still to copy with where each is kept, so the bot server can make a fresh link for each.
 * With `links` (row id -> https link): Orbit checks every file again against its own records, has the computer download it into the job's own folder and checks its size; a file with no link in the ask stays
 * `pending` (at most four links an ask: more files are brought a few at a time). A file added to the job later carries `added`; `skipped` names the added ones that could not be copied. Answers the same list, or
 * `{ ok: false, reason: 'file_failed', file, why }` (HTTP 200: a copy that did not work is an answer, the runner ends the job and names the file), or the usual refusals (409/404) for a job that is not Brick's to act on.
 * A `file_failed` with `added: true` is a file given after the job was made: the runner goes on without it and must not end the job for it.
 * The link never comes back, is never kept and is never logged. Auth: service token only.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ jobId: string }> }) {
  try {
    requireServiceToken(request);
  } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
    const { jobId } = await params;
    const done = await bringJobFiles(jobId, { epoch: parsed.data.epoch ?? null, ...(parsed.data.links ? { links: parsed.data.links } : {}) });
    if (done.ok) return NextResponse.json(done, { headers: { 'Cache-Control': 'no-store' } });
    if (done.reason === 'file_failed') return NextResponse.json(done, { headers: { 'Cache-Control': 'no-store' } });
    return NextResponse.json(refusalBody(done.reason), { status: done.reason === 'not_found' ? 404 : 409 });
  } catch (error) {
    // Where it broke, never the link or the file's name
    Sentry.captureException(error, { tags: { area: 'computer' } });
    console.error('[Computer] Could not bring a job its files:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
