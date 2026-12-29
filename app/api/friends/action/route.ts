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
// The everyday Block and its undo may name the person by chat address ("@...") in targetUuid, and may say when the choice
// was made (chosenAt, milliseconds; 0 when that is not known), in which browser (device) and as which of its choices (seq),
// and for which list (seen: that list's readAt). One that cannot be the later of the two is refused as superseded, and an
// undo takes off only a Block its maker had seen or made (lib/friends.ts chooseEveryday).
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
  const said = everyday && typeof body.chosenAt === 'number' && Number.isFinite(body.chosenAt) && body.chosenAt >= 0;
  // No later than now, so a device whose clock runs ahead does not outrank what is chosen next
  const chosenAt = said ? new Date(Math.min(body.chosenAt as number, Date.now())) : undefined;
  const given = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;
  const choice = {
    chosenAt,
    ...(typeof body.device === 'string' && body.device && body.device.length <= 100 && given(body.seq) ? { device: body.device, seq: body.seq } : {}),
    ...(given(body.seen) ? { seen: new Date(Math.min(body.seen, Date.now())) } : {}),
  };
  const reason = action === 'request' ? cleanReason(body.reason) : null;
  let relationship: Relationship | undefined;
  let superseded: FriendsError | undefined;
  for (const target of targets) {
    try {
      const after = await applyFriendAction(me, target, action as FriendAction, reason, choice);
      relationship ??= after;
    } catch (error) {
      // An address can have two holders: the choice still reaches the one it is not too old for
      if (!(error instanceof FriendsError && error.code === 'superseded')) throw error;
      superseded = error;
    }
  }
  if (relationship === undefined && superseded) throw superseded;
  return { relationship };
});
