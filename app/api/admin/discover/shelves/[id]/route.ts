import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { DiscoverError, retireShelf, shelfEditSchema, updateShelf } from '@/lib/discover-shelves';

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

/** PATCH /api/admin/discover/shelves/:id  { labelEn?, labelAr?, aliases?, order? } - renames or translates a shelf. A label change only: no item moves. Super admin only. */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await superAdmin(request);
    if (!user) return refused();
    const { id } = await params;
    const parsed = shelfEditSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data', details: z.treeifyError(parsed.error) }, { status: 400 });
    return NextResponse.json({ shelf: await updateShelf(id, parsed.data, user.id) });
  } catch (error) {
    return failed(error, 'editing a Discover shelf');
  }
}

/** DELETE /api/admin/discover/shelves/:id - retires the shelf (it is never deleted): its items show in New until they are moved on purpose. Super admin only. */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await superAdmin(request);
    if (!user) return refused();
    const { id } = await params;
    return NextResponse.json({ shelf: await retireShelf(id, user.id) });
  } catch (error) {
    return failed(error, 'retiring a Discover shelf');
  }
}
