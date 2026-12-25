import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { hiddenSystemOwnerId, notSystemRoom } from '@/lib/system-user';

const PAGE = 100;

// GET /api/admin/templates/maps/rooms?maps=id,id&skip=0: the rooms made from these entries, a page at a time.
export async function GET(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  const { searchParams } = new URL(request.url);
  const maps = (searchParams.get('maps') ?? '').split(',').filter(Boolean).slice(0, 50);
  const skip = Math.max(0, Math.trunc(Number(searchParams.get('skip'))) || 0);
  if (!maps.length) return NextResponse.json({ error: 'Choose a map.' }, { status: 400 });
  try {
    const hidden = await hiddenSystemOwnerId();
    const where = { templateMapId: { in: maps }, ...(hidden ? notSystemRoom(hidden) : {}) };
    const [rooms, total] = await Promise.all([
      prisma.room.findMany({
        where,
        select: { id: true, name: true, world: { select: { name: true, universe: { select: { name: true } } } } },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        skip,
        take: PAGE,
      }),
      prisma.room.count({ where }),
    ]);
    return NextResponse.json({ rooms, total });
  } catch (error) {
    console.error('Error listing the rooms of a map:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
