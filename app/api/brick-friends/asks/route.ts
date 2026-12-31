import { NextRequest, NextResponse } from 'next/server';
import { withOwner } from '@/lib/brick-friends/http';
import { askAction, changeAsk, listAsks } from '@/lib/brick-friends/asks';
import { corsHeaders } from '@/lib/cors';
import { FriendsError } from '@/lib/friends';

export const runtime = 'nodejs';
export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request, 'GET, POST, OPTIONS') });
}
export async function GET(request: NextRequest) {
  return withOwner(request, listAsks);
}
export async function POST(request: NextRequest) {
  return withOwner(request, async me => {
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      throw new FriendsError('expected_json', 415);
    }
    const body = askAction.safeParse(await request.json().catch(() => null));
    if (!body.success) throw new FriendsError('invalid_request', 400);
    return changeAsk(me, body.data);
  });
}
