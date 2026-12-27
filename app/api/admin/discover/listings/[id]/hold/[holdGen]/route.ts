import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { committedBeforeFailure, DiscoverError, expectHoldCount, releaseHold } from '@/lib/discover';

export const runtime = 'nodejs';

/**
 * DELETE /api/admin/discover/listings/:id/hold/:holdGen - lifts the item's hold only if it is still the hold the caller was shown: holdGen is
 * how many holds and releases the item had had (see expectHoldCount). Set, lifted or replaced since: nothing is released (409) and the caller
 * looks again. Super admin only.
 *
 * This is a route of its own, and holdGen is part of the address, on purpose: an Orbit from before it has no such route and answers 404, so a
 * page of this Orbit that is still open during a rollout or a rollback can never reach the older release that lifts whatever hold is there
 * without reading it (DELETE .../hold).
 */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string; holdGen: string }> }) {
  try {
    const user = await getSessionUser(request);
    if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
    const { id, holdGen } = await params;
    if (!/^(0|[1-9]\d{0,8})$/.test(holdGen)) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
    try {
      // Only the item's own hold: the holds that reach it from items that are gone are lifted by their own release (the case queue's)
      return NextResponse.json({ released: await releaseHold(id, user.id, undefined, undefined, expectHoldCount(Number(holdGen)), 'own') });
    } catch (error) {
      if (committedBeforeFailure(error)) return NextResponse.json({ released: true, reconciling: true });
      throw error;
    }
  } catch (error) {
    if (error instanceof DiscoverError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    Sentry.captureException(error, { tags: { area: 'discover' } });
    console.error('Error releasing a Discover hold:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
