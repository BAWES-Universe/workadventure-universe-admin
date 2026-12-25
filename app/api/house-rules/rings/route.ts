import { NextRequest } from 'next/server';
import { FriendsError } from '@/lib/friends';
import { friendsRoute } from '@/lib/friends-http';
import { ringReach } from '@/lib/house-rules-here';

/** More open tabs than this in different rooms is not someone ringing can reach anyway. */
const MAX_ROOMS = 20;

// GET /api/house-rules/rings?actorUuid=&playUri=&playUri= - may this caller ring someone who is in these rooms (game pusher only)
export const GET = friendsRoute('/api/house-rules/rings', async (request: NextRequest) => {
  const params = request.nextUrl.searchParams;
  const playUris = params.getAll('playUri');
  if (playUris.length === 0 || playUris.length > MAX_ROOMS) throw new FriendsError(`playUri must be given 1 to ${MAX_ROOMS} times`, 400);
  return { rings: await ringReach(params.get('actorUuid'), playUris) };
});
