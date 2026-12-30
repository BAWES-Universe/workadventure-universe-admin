import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { requireServiceToken } from '@/lib/service-tokens';
import { readRecord, RECORD_BATCH, RECORD_ENTRY_BYTES, writeRecord, type RecordRefusal } from '@/lib/computer-hands-record';
import { refusalBody } from '@/lib/computer-owner';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const epoch = z.number().int().positive();
const bodySchema = z
  .object({
    epoch,
    entries: z
      .array(
        z
          .object({
            n: z.number().int().min(1).max(1_000_000),
            at: z.number().int().positive(),
            kind: z.string().regex(/^[a-z_]{1,20}$/),
            data: z.record(z.string(), z.unknown()).refine((data) => Buffer.byteLength(JSON.stringify(data)) <= RECORD_ENTRY_BYTES),
          })
          .strict(),
      )
      .min(1)
      .max(RECORD_BATCH),
  })
  .strict();

const refused = (result: RecordRefusal) =>
  NextResponse.json(refusalBody(result.reason), { status: result.reason === 'not_found' ? 404 : 409 });

/**
 * GET /api/computer/jobs/:jobId/record?epoch=N[&after=n] - the record of a job the Brick does itself, for its owner (a bot server that
 * took the job up), a page at a time (`next`); the first page also has the steps still running and the file facts of earlier jobs. POST { epoch, entries: [{ n, at, kind, data }] } adds to it. Auth: service token only.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ jobId: string }> }) {
  try {
    requireServiceToken(request);
  } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const { jobId } = await params;
    const parsed = epoch.safeParse(Number(request.nextUrl.searchParams.get('epoch')));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
    const after = z.number().int().min(0).safeParse(Number(request.nextUrl.searchParams.get('after') ?? 0));
    if (!after.success) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
    const result = await readRecord(jobId, parsed.data, after.data);
    return result.ok ? NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } }) : refused(result);
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'computer' } });
    console.error('[Computer] A record could not be read:', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ jobId: string }> }) {
  try {
    requireServiceToken(request);
  } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const { jobId } = await params;
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    // Never the issues: they would carry the person's words back into logs
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
    const result = await writeRecord(jobId, parsed.data.epoch, parsed.data.entries);
    return result.ok ? NextResponse.json(result) : refused(result);
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'computer' } });
    console.error('[Computer] A record could not be kept:', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
