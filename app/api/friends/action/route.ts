import { NextRequest } from 'next/server';
import {
  FRIEND_ACTIONS,
  FriendsError,
  applyFriendAction,
  cleanReason,
  findAccount,
  findAccountByChatId,
  requireAccount,
  type FriendAction,
} from '@/lib/friends';
import { friendsRoute, readJsonObject, stringField } from '@/lib/friends-http';

// POST /api/friends/action { userUuid, targetUuid, action, reason? } - request, accept, ignore, cancel, remove, block,
// unblock. `reason` is the player's own words sent with a request. The everyday Block and its undo may name the person by
// chat address ("@...") in targetUuid.
export const POST = friendsRoute('/api/friends/action', async (request: NextRequest) => {
  const body = await readJsonObject(request);
  const action = body.action;
  if (typeof action !== 'string' || !FRIEND_ACTIONS.includes(action as FriendAction)) {
    throw new FriendsError('unknown_action', 400);
  }
  const me = await requireAccount(stringField(body.userUuid));
  const targetUuid = stringField(body.targetUuid);
  if (!targetUuid) throw new FriendsError('targetUuid is required', 400);
  const everyday = action === 'block_requests' || action === 'unblock_requests';
  const target = everyday && targetUuid.startsWith('@') ? await findAccountByChatId(targetUuid) : await findAccount(targetUuid);
  if (!target) throw new FriendsError('player_not_found', 404);
  const reason = action === 'request' ? cleanReason(body.reason) : null;
  return { relationship: await applyFriendAction(me, target, action as FriendAction, reason) };
});
