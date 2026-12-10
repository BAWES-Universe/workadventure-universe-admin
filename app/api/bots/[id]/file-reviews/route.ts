import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { requireServiceToken } from '@/lib/service-tokens';
import { resolveUsagePerson } from '@/lib/usage-person';
import { REVIEW_MAX_ITEMS, UNREADABLE_REASONS, beginReview, findReview, reviewGate, reviewOriginSchema } from '@/lib/file-reviews';

export const runtime = 'nodejs';

const bodySchema = z
  .object({
    userId: z.string().min(1).max(255),
    isGuest: z.boolean().optional(),
    /** Where this comes from: the person's own direct chat with the Brick (anything else is refused). */
    origin: reviewOriginSchema.optional(),
    /** The chat file to review: its short id (`f12`), read from Orbit's own record. */
    file: z.union([z.string().min(1).max(12), z.number().int().min(1).max(999_999_999)]),
    title: z.string().trim().min(1).max(120),
    /** The files inside it, in the order they will be reviewed. A file the Brick cannot read here says so and why. */
    members: z
      .array(z.object({ name: z.string().min(1).max(1024), state: z.enum(['pending', 'unreadable']).optional(), reason: z.enum(UNREADABLE_REASONS).optional() }).strict())
      .min(1)
      .max(REVIEW_MAX_ITEMS * 5),
  })
  .strict();

/** A refusal is told in a word the game turns into plain words. 404 for a record that is not there, 409 for the rest. */
const statusOf = (reason: string) => (reason === 'not_found' || reason === 'file_gone' ? 404 : reason === 'bad_input' || reason === 'too_many' ? 400 : 409);

/**
 * POST /api/bots/:id/file-reviews { userId, isGuest?, origin: { kind: 'dm', ref }, file, title, members: [{ name, state?, reason? }] } - begin the review of a chat file, or carry on the one that was stopped (file reading, step 8).
 * Answers `{ ok: true, resumed, skippedAlreadyReviewed, review }`: `review` has found / readHere / reviewed told apart, the files not yet reviewed and the ones it cannot read. Only the Brick's owner, from their direct chat (`origin`): else `not_owner` / `file_not_dm`. A file that is not the person's own,
 * not from their direct chat with this Brick, gone or too big is `{ ok: false, reason }`. Auth: service token only.
 *
 * GET /api/bots/:id/file-reviews?userId=&isGuest=&origin=dm&file=f12 - the latest review of that file, and whether the file is still the one that was reviewed (`file: 'same' | 'changed'`).
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
  } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
    const { id } = await params;
    const who = await resolveUsagePerson(parsed.data.userId, parsed.data.isGuest);
    if (who.lookupFailed) return NextResponse.json({ error: 'Could not tell who this was for, ask again', retry: true }, { status: 503 });
    // A guest has no files of their own to review
    if (!who.personId) return NextResponse.json({ ok: false, reason: 'file_not_yours' }, { status: 409 });
    const gate = await reviewGate(id, who.personId, parsed.data.origin);
    if (gate) return NextResponse.json({ ok: false, reason: gate }, { status: 409 });
    const begun = await beginReview(id, who.personId, parsed.data.file, { title: parsed.data.title, members: parsed.data.members });
    if (!begun.ok) return NextResponse.json(begun, { status: statusOf(begun.reason) });
    return NextResponse.json(begun, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    // Where it broke, never a file's name or a note
    Sentry.captureException(error, { tags: { area: 'file-reviews' } });
    console.error('[FileReviews] Could not begin a review:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
  } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const { id } = await params;
    const userId = request.nextUrl.searchParams.get('userId');
    const file = request.nextUrl.searchParams.get('file');
    if (!userId || !file) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
    const who = await resolveUsagePerson(userId, request.nextUrl.searchParams.get('isGuest') === 'true');
    if (who.lookupFailed) return NextResponse.json({ error: 'Could not tell who this was for, ask again', retry: true }, { status: 503 });
    if (!who.personId) return NextResponse.json({ ok: false, reason: 'not_found' }, { status: 404 });
    const gate = await reviewGate(id, who.personId, request.nextUrl.searchParams.get('origin') === 'dm' ? { kind: 'dm', ref: 'dm' } : null);
    if (gate) return NextResponse.json({ ok: false, reason: gate }, { status: 409 });
    const found = await findReview(id, who.personId, { ref: file });
    return NextResponse.json(found, { status: found.ok ? 200 : statusOf(found.reason), headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'file-reviews' } });
    console.error('[FileReviews] Could not look up a review:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
