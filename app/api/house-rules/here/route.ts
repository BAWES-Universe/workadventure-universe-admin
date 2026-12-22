import { NextRequest } from 'next/server';
import { FriendsError } from '@/lib/friends';
import { friendsRoute } from '@/lib/friends-http';
import { houseRulesHere } from '@/lib/house-rules-here';

// GET /api/house-rules/here?userUuid=&playUri= - the rules of the room the player or guest is in (game pusher only)
export const GET = friendsRoute('/api/house-rules/here', async (request: NextRequest) => {
  const params = request.nextUrl.searchParams;
  const playUri = params.get('playUri');
  if (!playUri) throw new FriendsError('playUri is required', 400);
  return { rules: await houseRulesHere(params.get('userUuid'), playUri) };
});
