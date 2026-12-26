import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { requireServiceToken } from '@/lib/service-tokens';
import { resolveUsagePerson } from '@/lib/usage-person';
import { LOOK_VIEWS, lookAtComputer } from '@/lib/computer-look';
import { CLOSED_FILES_MAX } from '@/lib/computer-look-script';

export const runtime = 'nodejs';

const askSchema = z
  .object({
    userId: z.string().min(1).max(255),
    isGuest: z.boolean().optional(),
    view: z.enum(LOOK_VIEWS).default('overview'),
    path: z.string().max(300).optional(),
    query: z.string().max(200).optional(),
    offset: z.number().int().min(0).max(100_000_000).optional(),
    allow: z
      .array(z.object({ path: z.string().min(1).max(300), sha256: z.string().regex(/^[0-9a-f]{64}$/) }).strict())
      .max(CLOSED_FILES_MAX)
      .optional(),
  })
  .strict();

/**
 * POST /api/bots/:id/computer-look { userId, isGuest, view, path, query, offset, allow } - the Brick looks at its own computer to answer its owner (lib/computer-look):
 * a POST so a file's name and the words searched for are in the body, never in an address that logs and traces keep. `view` is overview, files, read, search or jobs. Someone else's Brick or a guest: `{ mine: false }`. Who it is for could not be looked up: 503 `{ retry: true }`.
 * A file that mentions a password stays closed (`closed` in the answer) unless `allow` names it with the fingerprint it had when the person said yes.
 * Reads only: it never makes, wakes or changes a computer. Auth: service token only.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
  } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const { id } = await params;
    const asked = askSchema.safeParse(await request.json().catch(() => null));
    if (!asked.success) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
    const { userId, isGuest, ...input } = asked.data;
    const person = await resolveUsagePerson(userId, isGuest === true);
    if (person.lookupFailed) return NextResponse.json({ retry: true }, { status: 503 });
    const look = person.personId ? await lookAtComputer(id, person.personId, input) : null;
    return NextResponse.json(look ?? { mine: false }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error looking at a Brick computer:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
