import { NextRequest } from 'next/server';
import { openFriendLink } from '@/lib/friends-discover';
import { friendsRoute } from '@/lib/friends-http';

// GET /api/friends/link?code=&userUuid= - the card behind a friend link (/u/<code>); no userUuid for a guest
export const GET = friendsRoute('/api/friends/link', async (request: NextRequest) => {
  const params = request.nextUrl.searchParams;
  return openFriendLink(params.get('code') ?? '', params.get('userUuid'));
});
