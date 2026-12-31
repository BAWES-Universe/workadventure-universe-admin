import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { requireServiceToken } from '@/lib/service-tokens';
import { resolveUsagePerson } from '@/lib/usage-person';
import { FINDINGS_MAX, NOTE_CHARS, PAGE_MAX, PROBLEM_CHARS, STOP_REASONS, TAB_MAX, UNREADABLE_REASONS, endReview, findReview, recordItem, reviewGate, reviewOriginSchema } from '@/lib/file-reviews';

export const runtime = 'nodejs';

const who = { userId: z.string().min(1).max(255), isGuest: z.boolean().optional(), /** Where this comes from: the person's own direct chat with the Brick. */ origin: reviewOriginSchema.optional() };

const bodySchema = z.discriminatedUnion('action', [
  // One file of the review has been gone through (or could not be read): a name the review listed, a short note, how many problems
  z
    .object({
      ...who,
      action: z.literal('item'),
      name: z.string().min(1).max(1024),
      state: z.enum(['reviewed', 'unreadable']),
      reason: z.enum(UNREADABLE_REASONS).optional(),
      note: z.string().max(NOTE_CHARS * 8).optional(),
      findings: z.number().int().min(0).max(FINDINGS_MAX).optional(),
      /** Each problem with where it is, so the finished card can link it (a page of a PDF, a tab of a spreadsheet). */
      problems: z
        .array(z.object({ text: z.string().min(1).max(PROBLEM_CHARS * 8), page: z.number().int().min(1).max(PAGE_MAX).optional(), tab: z.number().int().min(1).max(TAB_MAX).optional(), onComputer: z.boolean().optional() }).strict())
        .max(FINDINGS_MAX)
        .optional(),
    })
    .strict(),
  // The review ends: finished only when every file it can read is reviewed, otherwise stopped, with why
  z.object({ ...who, action: z.literal('end'), reason: z.enum(STOP_REASONS).optional() }).strict(),
]);

const statusOf = (reason: string) => (reason === 'not_found' || reason === 'file_gone' ? 404 : reason === 'bad_input' || reason === 'too_many' ? 400 : 409);

/**
 * POST /api/bots/:id/file-reviews/:reviewId { userId, action: 'item' | 'end', ... } - keep a note of one file as the review goes, or end it (file reading, step 8).
 * Answers `{ ok: true, review }` with the numbers told apart (found / readHere / reviewed), or `{ ok: false, reason }`. Only the person's own running review, and only a file the review listed.
 * GET /api/bots/:id/file-reviews/:reviewId?userId=&isGuest=&origin=dm - the review as it stands, with every note, and whether its file is still the one that was reviewed. Auth: service token only.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string; reviewId: string }> }) {
  try {
    requireServiceToken(request);
  } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
    const { id, reviewId } = await params;
    const person = await resolveUsagePerson(parsed.data.userId, parsed.data.isGuest);
    if (person.lookupFailed) return NextResponse.json({ error: 'Could not tell who this was for, ask again', retry: true }, { status: 503 });
    if (!person.personId) return NextResponse.json({ ok: false, reason: 'not_found' }, { status: 404 });
    const gate = await reviewGate(id, person.personId, parsed.data.origin);
    if (gate) return NextResponse.json({ ok: false, reason: gate }, { status: 409 });
    const done =
      parsed.data.action === 'item'
        ? await recordItem(id, person.personId, reviewId, parsed.data)
        : await endReview(id, person.personId, reviewId, parsed.data.reason);
    return NextResponse.json(done, { status: done.ok ? 200 : statusOf(done.reason), headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'file-reviews' } });
    console.error('[FileReviews] Could not keep a review:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string; reviewId: string }> }) {
  try {
    requireServiceToken(request);
  } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const { id, reviewId } = await params;
    const userId = request.nextUrl.searchParams.get('userId');
    if (!userId) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
    const person = await resolveUsagePerson(userId, request.nextUrl.searchParams.get('isGuest') === 'true');
    if (person.lookupFailed) return NextResponse.json({ error: 'Could not tell who this was for, ask again', retry: true }, { status: 503 });
    if (!person.personId) return NextResponse.json({ ok: false, reason: 'not_found' }, { status: 404 });
    const gate = await reviewGate(id, person.personId, request.nextUrl.searchParams.get('origin') === 'dm' ? { kind: 'dm', ref: 'dm' } : null);
    if (gate) return NextResponse.json({ ok: false, reason: gate }, { status: 409 });
    const found = await findReview(id, person.personId, { reviewId });
    return NextResponse.json(found, { status: found.ok ? 200 : statusOf(found.reason), headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'file-reviews' } });
    console.error('[FileReviews] Could not read a review:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
