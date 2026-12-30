import { NextRequest, NextResponse } from 'next/server';
import { validateServiceToken } from '@/lib/service-tokens';
import { operation, run } from '@/lib/brick-friends/runner';
import { FriendsError } from '@/lib/friends';

export const runtime = 'nodejs';
export async function POST(request: NextRequest) {
  if (!validateServiceToken(request)) return NextResponse.json({}, { status: 401 });
  const command = operation.safeParse(await request.json().catch(() => null));
  if (!command.success) return NextResponse.json({}, { status: 400 });
  try {
    return NextResponse.json(await run(command.data), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return NextResponse.json({}, { status: error instanceof FriendsError ? error.status : 503 });
  }
}
