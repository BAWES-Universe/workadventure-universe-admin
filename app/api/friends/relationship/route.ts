import { NextRequest } from 'next/server';
import { standingWith } from '@/lib/contact';
import { FriendsError, findAccount, loadPeopleSettings, relationshipBetween, requireAccount, sharesMemberWorld } from '@/lib/friends';
import { friendsRoute } from '@/lib/friends-http';

// GET /api/friends/relationship?userUuid=&targetUuid= - how the pair stands, whether one may ask the other over (lib/contact.ts),
// whether they are members of a world together (what older games go by), and the target's invite and location settings
export const GET = friendsRoute('/api/friends/relationship', async (request: NextRequest) => {
  const params = request.nextUrl.searchParams;
  const me = await requireAccount(params.get('userUuid'));
  const targetUuid = params.get('targetUuid');
  if (!targetUuid) throw new FriendsError('targetUuid is required', 400);
  const target = await findAccount(targetUuid);
  if (!target) throw new FriendsError('player_not_found', 404);
  const settings = await loadPeopleSettings(target.id);
  return {
    relationship: await relationshipBetween(me, target),
    mayInvite: (await standingWith(me.id, [target.id])).invitable.has(target.id),
    sharedWorld: await sharesMemberWorld(me.id, target.id),
    target: { ringFrom: settings.ringFrom, friendsSeeLocation: settings.friendsSeeLocation },
  };
});
