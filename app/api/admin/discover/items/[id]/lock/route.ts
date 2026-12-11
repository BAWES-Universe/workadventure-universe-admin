import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { DiscoverError, lockShelf, unlockShelf } from '@/lib/discover';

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

const lockSchema = z.object({ shelfId: z.string().uuid().nullable() }).strict();

/**
 * PUT /api/admin/discover/items/:id/lock  { shelfId }
 * Locks an item's shelf: it beats the maker's choice, and it records who set it. `shelfId: null` locks "None (New only)". Super admin only.
 * `:id` is the Discover item (the status the maker reads names it).
 */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await superAdmin(request);
    if (!user) return refused();
    const { id } = await params;
    const parsed = lockSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data', details: z.treeifyError(parsed.error) }, { status: 400 });
    await lockShelf(id, parsed.data.shelfId, user.id);
    return NextResponse.json({ locked: true });
  } catch (error) {
    return failed(error, 'locking a Discover shelf');
  }
}

/** DELETE /api/admin/discover/items/:id/lock - takes the lock away: the maker's choice, or the automatic one, decides again. Super admin only. */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await superAdmin(request);
    if (!user) return refused();
    const { id } = await params;
    await unlockShelf(id, user.id);
    return NextResponse.json({ locked: false });
  } catch (error) {
    return failed(error, 'unlocking a Discover shelf');
  }
}
