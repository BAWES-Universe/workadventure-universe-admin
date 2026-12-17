import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { DiscoverError, createShelf, listShelves, newShelfSchema } from '@/lib/discover-shelves';

export const runtime = 'nodejs';

async function superAdmin(request: NextRequest) {
  const user = await getSessionUser(request);
  return user && isSuperAdmin(user.email) ? user : null;
}
const refused = () => NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });

/** GET /api/admin/discover/shelves - every shelf, retired ones too. Super admin only. */
export async function GET(request: NextRequest) {
  try {
    if (!(await superAdmin(request))) return refused();
    return NextResponse.json({ shelves: await listShelves({ includeRetired: true }) });
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'discover' } });
    console.error('Error listing Discover shelves:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/** POST /api/admin/discover/shelves  { slug, labelEn, labelAr, aliases?, order? } - a new shelf. The slug never changes afterwards. Super admin only. */
export async function POST(request: NextRequest) {
  try {
    const user = await superAdmin(request);
    if (!user) return refused();
    const parsed = newShelfSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data', details: z.treeifyError(parsed.error) }, { status: 400 });
    return NextResponse.json({ shelf: await createShelf(parsed.data, user.id) }, { status: 201 });
  } catch (error) {
    if (error instanceof DiscoverError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    Sentry.captureException(error, { tags: { area: 'discover' } });
    console.error('Error creating a Discover shelf:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
