import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { moveOldMapRoomsBack, moveRecord } from '@/lib/old-map-move';

// GET /api/admin/templates/maps/old-map: where the rooms of the old outside map are now.
export async function GET(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  return NextResponse.json({ move: await moveRecord() });
}

// DELETE /api/admin/templates/maps/old-map: the way back. Those rooms open the old page again, and stay there.
export async function DELETE(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  try {
    const result = await moveOldMapRoomsBack();
    if (!result.done) {
      const error = result.moved
        ? `${result.moved} moved back, but ${result.why}. Try again.`
        : `Nothing was moved: ${result.why}.`;
      return NextResponse.json({ error }, { status: 409 });
    }
    return NextResponse.json({ rooms: result.rooms });
  } catch (error) {
    console.error('[OldMap] Moving back failed:', error);
    return NextResponse.json({ error: 'Not every room could be moved back. Try again.' }, { status: 503 });
  }
}
