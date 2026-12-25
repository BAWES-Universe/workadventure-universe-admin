import { NextRequest } from 'next/server';
import { FriendsError, findAccount, requireAccount } from '@/lib/friends';
import { messageFirstChatId } from '@/lib/friends-discover';
import { friendsRoute, readJsonObject, stringField } from '@/lib/friends-http';

// POST /api/friends/message-first { userUuid, targetUuid } - the chat ID of someone whose request is waiting for you
export const POST = friendsRoute('/api/friends/message-first', async (request: NextRequest) => {
  const body = await readJsonObject(request);
  const me = await requireAccount(stringField(body.userUuid));
  const targetUuid = stringField(body.targetUuid);
  if (!targetUuid) throw new FriendsError('targetUuid is required', 400);
  const requester = await findAccount(targetUuid);
  if (!requester) throw new FriendsError('player_not_found', 404);
  return { chatId: await messageFirstChatId(me, requester) };
});
