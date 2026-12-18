import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { DiscoverError, expectHoldCount, holdListing, releaseHold } from '@/lib/discover';
import { NEEDS_CHANGES_REASONS } from '@/lib/discover-reasons';

export const runtime = 'nodejs';

async function superAdmin(request: NextRequest) {
  const user = await getSessionUser(request);
  return user && isSuperAdmin(user.email) ? user : null;
}
const refused = () => NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
const failed = (error: unknown, what: string) => {
  if (error instanceof DiscoverError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
  Sentry.captureException(error, { tags: { area: 'discover' } });
  console.error(`Error ${what}:`, error);
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
};

const holdSchema = z.object({ reason: z.enum(NEEDS_CHANGES_REASONS) }).strict();

/**
 * PUT /api/admin/discover/listings/:id/hold  { reason }
 * Universe takes one listed version off Discover with a fixed reason (an upheld report, something a check let through). The maker sees "needs
 * changes" with that reason; a pending check can never put it back, and turning the setting off and on, or unpublishing and publishing again,
 * brings it back held. The hold is on the whole ITEM, across all its versions (not on the one version the listing names): republishing, or a new
 * version, does not release it and does not trigger a check. It also reaches copies of a page and templates with the same content. Only DELETE
 * lifts it. Logged with who did it. Super admin only.
 */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await superAdmin(request);
    if (!user) return refused();
    const { id } = await params;
    const parsed = holdSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data', details: z.treeifyError(parsed.error) }, { status: 400 });
    return NextResponse.json({ held: true, listed: await holdListing(id, parsed.data.reason, user.id) });
  } catch (error) {
    return failed(error, 'holding a Discover listing');
  }
}

/**
 * DELETE /api/admin/discover/listings/:id/hold[?holdGen=N] - lifts the hold: the version is checked again like a new one. Super admin only.
 * holdGen is what the caller saw of the hold (how many holds and releases the item had had): when it is given and the hold was set, lifted or
 * replaced since, nothing is released (409) and the caller looks again.
 */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await superAdmin(request);
    if (!user) return refused();
    const { id } = await params;
    const asked = request.nextUrl.searchParams.get('holdGen');
    const holdGen = asked === null ? undefined : z.coerce.number().pipe(z.int32().min(0)).safeParse(asked);
    if (holdGen && !holdGen.success) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
    return NextResponse.json({ released: await releaseHold(id, user.id, undefined, undefined, holdGen ? expectHoldCount(holdGen.data) : undefined) });
  } catch (error) {
    return failed(error, 'releasing a Discover hold');
  }
}
