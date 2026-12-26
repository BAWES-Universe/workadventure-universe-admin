import { NextRequest } from 'next/server';
import {
  FRIEND_ACTIONS,
  FriendsError,
  applyFriendAction,
  cleanReason,
  findAccount,
  findAccountsByChatId,
  requireAccount,
  type Account,
  type FriendAction,
  type Relationship,
} from '@/lib/friends';
import { friendsRoute, readJsonObject, stringField } from '@/lib/friends-http';

// POST /api/friends/action { userUuid, targetUuid, action, reason? } - request, accept, ignore, cancel, remove, block,
// unblock. `reason` is the player's own words sent with a request.
// The everyday Block and its undo may name the person by chat address ("@...") in targetUuid.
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
  let targets: Account[];
  if (everyday && targetUuid.startsWith('@')) targets = await findAccountsByChatId(targetUuid);
  else targets = [await findAccount(targetUuid)].filter((one): one is Account => !!one);
  // Your own account can hold the address too: it is not one to block
  const others = targets.filter((one) => one.id !== me.id);
  if (others.length > 0) targets = others;
  if (targets.length === 0) throw new FriendsError('player_not_found', 404);
  const reason = action === 'request' ? cleanReason(body.reason) : null;
  let relationship: Relationship | undefined;
  for (const target of targets) {
    const after = await applyFriendAction(me, target, action as FriendAction, reason);
    relationship ??= after;
  }
  return { relationship };
});
