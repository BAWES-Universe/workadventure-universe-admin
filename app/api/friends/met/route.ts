import { NextRequest } from 'next/server';
import { FriendsError, requireAccount } from '@/lib/friends';
import { MAX_MET_AT_ONCE, friendLinkCode, listMet, recordMet } from '@/lib/friends-discover';
import { friendsRoute, readJsonObject, stringField } from '@/lib/friends-http';

// GET /api/friends/met?userUuid= - the "Add a friend" screen: the player's friend link code and the people they've met
export const GET = friendsRoute('/api/friends/met', async (request: NextRequest) => {
  const me = await requireAccount(request.nextUrl.searchParams.get('userUuid'));
  return { linkCode: await friendLinkCode(me), people: await listMet(me) };
});

// POST /api/friends/met { userUuid, otherUuids, playUri } - the game saw this player join a bubble with these players
export const POST = friendsRoute('/api/friends/met', async (request: NextRequest) => {
  const body = await readJsonObject(request);
  const userUuid = stringField(body.userUuid);
  const playUri = stringField(body.playUri);
  const others = body.otherUuids;
  if (!userUuid || !playUri) throw new FriendsError('userUuid and playUri are required', 400);
  if (!Array.isArray(others) || others.length > MAX_MET_AT_ONCE || !others.every((uuid) => typeof uuid === 'string')) {
    throw new FriendsError(`otherUuids must be at most ${MAX_MET_AT_ONCE} strings`, 400);
  }
  return { kept: await recordMet(userUuid, others as string[], playUri) };
});
