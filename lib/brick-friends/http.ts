import type { NextRequest } from 'next/server';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { FriendsError } from '@/lib/friends';

export async function withOwner(request: NextRequest, run: (owner: string) => Promise<unknown>) {
  try {
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    const result = brickJson(request, await run(owner.userId));
    result.headers.set('Cache-Control', 'private, no-store');
    return result;
  } catch (error) {
    if (error instanceof FriendsError) return brickJson(request, { error: error.code }, error.status);
    return brickJson(request, { error: 'try_again' }, 503);
  }
}
