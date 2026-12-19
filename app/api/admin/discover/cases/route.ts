import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { DiscoverError } from '@/lib/discover';
import { handleCase, openCases } from '@/lib/discover-cases';

export const runtime = 'nodejs';

const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });

async function admin(request: NextRequest, run: (adminId: string) => Promise<NextResponse>) {
  try {
    const user = await getSessionUser(request);
    if (!user || !isSuperAdmin(user.email)) return reply({ error: 'Forbidden' }, 403);
    return await run(user.id);
  } catch (error) {
    if (error instanceof DiscoverError) return reply({ error: error.code }, error.status);
    return reply({ error: 'Internal server error' }, 500);
  }
}

export function GET(request: NextRequest) {
  return admin(request, async (adminId) => {
    const before = z.coerce.number().pipe(z.int32().positive()).optional().safeParse(request.nextUrl.searchParams.get('before') ?? undefined);
    if (!before.success) return reply({ error: 'Invalid request data' }, 400);
    return reply(await openCases(adminId, before.data));
  });
}

const change = z.object({
  number: z.int32().positive(), action: z.enum(['hold', 'release', 'close']),
  // What the tab was showing, sent back as it was read
  reviewAt: z.iso.datetime().nullable(), heldAt: z.iso.datetime().nullable(), holdGen: z.int32().min(0), orphan: z.string().regex(/^[0-9a-f]{24}$/).nullable(), listingId: z.string().min(1).max(100),
}).strict();

export function PATCH(request: NextRequest) {
  return admin(request, async (adminId) => {
    if (request.headers.get('sec-fetch-site') === 'cross-site') return reply({ error: 'Forbidden' }, 403);
    const body = change.safeParse(await request.json().catch(() => null));
    if (!body.success) return reply({ error: 'Invalid request data' }, 400);
    const { number, action, reviewAt, heldAt, holdGen, orphan, listingId } = body.data;
    return reply(await handleCase(number, action, { reviewAt: reviewAt ? new Date(reviewAt) : null, heldAt: heldAt ? new Date(heldAt) : null, holdGen, orphan, listingId }, adminId));
  });
}
