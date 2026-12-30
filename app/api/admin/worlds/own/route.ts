import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { ownWorld } from '@/lib/first-place';

// POST /api/admin/worlds/own: the world a first room goes in, made (with its universe) for somebody who has none.
export async function POST(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  try {
    return NextResponse.json({ world: await ownWorld(user) });
  } catch (error) {
    console.error('Error making a first world:', error);
    return NextResponse.json({ error: 'Your place could not be made. Try again.' }, { status: 500 });
  }
}
