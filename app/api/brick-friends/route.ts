import { NextRequest, NextResponse } from 'next/server';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { corsHeaders } from '@/lib/cors';
import { FriendsError } from '@/lib/friends';
import { changeConnection, connectionAction, listConnections } from '@/lib/brick-friends/connections';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request, 'GET, POST, OPTIONS') });
}

async function forOwner(request: NextRequest, run: (ownerId: string) => Promise<unknown>) {
  try {
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    const response = brickJson(request, await run(owner.userId));
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  } catch (error) {
    if (error instanceof FriendsError) return brickJson(request, { error: error.code }, error.status);
    // Never echo or log the question, even on a failed write.
    return brickJson(request, { error: 'try_again' }, 503);
  }
}

export async function GET(request: NextRequest) {
  return forOwner(request, listConnections);
}

export async function POST(request: NextRequest) {
  return forOwner(request, async (ownerId) => {
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      throw new FriendsError('expected_json', 415);
    }
    const command = connectionAction.safeParse(await request.json().catch(() => null));
    if (!command.success) throw new FriendsError('invalid_request', 400);
    return changeConnection(ownerId, command.data);
  });
}
