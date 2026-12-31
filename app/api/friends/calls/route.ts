import type { NextRequest } from 'next/server';
import { FriendsError, requireAccount } from '@/lib/friends';
import { friendsRoute, readJsonObject, stringField } from '@/lib/friends-http';
import { changeGrant, checkFriendCall, readCallSettings, saveCallSetting } from '@/lib/friend-calls';
import { isCallFrom } from '@/lib/people-settings';

// The same authenticated Game service as /api/friends/action supplies the signed-in actor. No browser
// assertion about friendship, a DM, a prior check or a grant is evidence that someone is allowed to ring.
export const POST = friendsRoute('/api/friends/calls', async (request: NextRequest) => {
  const body = await readJsonObject(request);
  const me = await requireAccount(stringField(body.userUuid));
  const action = body.action;
  if (action === 'settings') return readCallSettings(me);
  if (action === 'set') {
    if (!isCallFrom(body.callFrom)) throw new FriendsError('invalid_value:callFrom', 400);
    return saveCallSetting(me, body.callFrom);
  }
  if (action !== 'check' && action !== 'allow' && action !== 'stop') throw new FriendsError('unknown_action', 400);
  const target = stringField(body.targetUuid);
  if (!target) throw new FriendsError('targetUuid is required', 400);
  // Only the game service reaches this route, so only it says a call is already running.
  if (action === 'check') return checkFriendCall(me, target, body.running === true);
  return changeGrant(me, target, action);
});
