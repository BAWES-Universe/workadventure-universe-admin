import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { committedBeforeFailure, DiscoverError, holdListing, releaseHold } from '@/lib/discover';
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
 * DELETE /api/admin/discover/listings/:id/hold - lifts the hold: the version is checked again like a new one. Super admin only. It lifts the
 * item's own hold and every hold that reaches it from an item that is gone (the way to lift those from a copy), whichever hold is there now:
 * a caller that must lift only the hold it was shown uses DELETE .../hold/:holdGen.
 */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await superAdmin(request);
    if (!user) return refused();
    const { id } = await params;
    try {
      return NextResponse.json({ released: await releaseHold(id, user.id) });
    } catch (error) {
      // The release committed; only bringing the items it reached in line failed (the sweep finishes it)
      if (committedBeforeFailure(error)) return NextResponse.json({ released: true, reconciling: true });
      throw error;
    }
  } catch (error) {
    return failed(error, 'releasing a Discover hold');
  }
}
