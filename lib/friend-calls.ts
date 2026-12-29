import type { Prisma } from '@prisma/client';
import { prisma } from './db';
import { FriendsError, orderedPair, type Account } from './friends';
import { callBlocked, decideFriendCall } from './friend-call-policy';
import { CALL_FROM_KEY, callFromPreference, type CallFrom } from './people-settings';

type Db = Prisma.TransactionClient;

async function audience(db: Db, userId: string) {
  return callFromPreference(await db.userPreference.findUnique({
    where: { userId_key: { userId, key: CALL_FROM_KEY } },
    select: { value: true },
  }));
}

/** A direct chat can know only an address. An old address can belong to several accounts. Never guess. */
async function peer(db: Db, me: Account, target: string) {
  const where = target.startsWith('@') ? { matrixChatId: target } : { uuid: target };
  const people = await db.user.findMany({
    where: { ...where, isGuest: false },
    select: { id: true, uuid: true, name: true, matrixChatId: true },
  });
  return people.length === 1 && people[0].id !== me.id ? people[0] : null;
}

async function standing(db: Db, me: string, other: string) {
  const row = await db.friendship.findUnique({
    where: { user1Id_user2Id: orderedPair(me, other) },
    select: { status: true },
  });
  // The everyday block leaves a friendship in place. Both it and a second People block live here.
  const block = await db.playerBlock.findFirst({
    where: { OR: [{ blockerId: me, blockedId: other }, { blockerId: other, blockedId: me }] },
    select: { kind: true },
  });
  return { status: row?.status ?? null, playerBlock: !!block };
}

/** Read one committed picture of both players, their grants, the recipient's choice and any block. */
export async function checkFriendCall(me: Account, target: string, running = false) {
  return prisma.$transaction(async (db) => {
    const other = await peer(db, me, target);
    if (!other) return decideFriendCall(null);
    const relation = await standing(db, me.id, other.id);
    if (callBlocked(relation)) return decideFriendCall(null);
    const grants = await db.friendCallGrant.findMany({
      where: { OR: [{ recipientId: me.id, callerId: other.id }, { recipientId: other.id, callerId: me.id }] },
      select: { recipientId: true },
    });
    const decision = decideFriendCall({
      ...relation,
      callFrom: await audience(db, other.id),
      grantedByTarget: grants.some((grant) => grant.recipientId === other.id),
      grantedByMe: grants.some((grant) => grant.recipientId === me.id),
    }, running);
    if (!decision.allowed) return decision;
    // A chat address can contain part of an email. Only return an address the caller supplied or one
    // already shared by the friends list. Do not send a missed call to an ambiguous destination.
    const address = other.matrixChatId;
    const chatId = address?.startsWith('@') && (
      address === target || (decision.isFriend && (await peer(db, me, address))?.id === other.id)
    ) ? address : null;
    return { ...decision, targetUuid: other.uuid, name: other.name, chatId };
  }, { isolationLevel: 'RepeatableRead' });
}

async function settings(db: Db, me: Account) {
  const callFrom = await audience(db, me.id);
  const grants = await db.friendCallGrant.findMany({
    where: { recipientId: me.id, caller: { isGuest: false } },
    select: { createdAt: true, caller: { select: { id: true, uuid: true, name: true } } },
    orderBy: [{ createdAt: 'desc' }, { callerId: 'asc' }],
  });
  const ids = grants.map(({ caller }) => caller.id);
  const friends = ids.length === 0 ? [] : await db.friendship.findMany({
    where: { status: 'accepted', OR: [{ user1Id: me.id, user2Id: { in: ids } }, { user2Id: me.id, user1Id: { in: ids } }] },
    select: { user1Id: true, user2Id: true },
  });
  const friendIds = new Set(friends.map((row) => row.user1Id === me.id ? row.user2Id : row.user1Id));
  const allowed = grants.map(({ caller, createdAt }) => ({
    uuid: caller.uuid, name: caller.name, allowedAt: createdAt.getTime(), isFriend: friendIds.has(caller.id),
  }));
  return { callFrom, allowed };
}

export async function readCallSettings(me: Account) {
  return prisma.$transaction((db) => settings(db, me), { isolationLevel: 'RepeatableRead' });
}

export async function saveCallSetting(me: Account, callFrom: CallFrom) {
  return prisma.$transaction(async (db) => {
    const key = { userId: me.id, key: CALL_FROM_KEY };
    await db.userPreference.upsert({
      where: { userId_key: key }, create: { ...key, value: callFrom }, update: { value: callFrom },
    });
    return settings(db, me);
  });
}

/**
 * Only the actor can give another person permission to call them. Accepting a message is never
 * itself a grant. The Game offers this separate action in the accepted direct chat.
 */
export async function changeGrant(me: Account, target: string, action: 'allow' | 'stop') {
  return prisma.$transaction(async (db) => {
    const other = await peer(db, me, target);
    if (!other) throw new FriendsError('unavailable', 409);
    // Same lock and order as applyFriendAction. A concurrent block either removes the grant in its
    // own transaction or commits before our read, so an unblock cannot revive a stale grant.
    const { user1Id, user2Id } = orderedPair(me.id, other.id);
    await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`friends:${user1Id}:${user2Id}`}, 0))`;
    const pair = { recipientId: me.id, callerId: other.id };
    if (action === 'stop') {
      await db.friendCallGrant.deleteMany({ where: pair });
    } else {
      if (callBlocked(await standing(db, me.id, other.id))) throw new FriendsError('unavailable', 409);
      await db.friendCallGrant.upsert({ where: { recipientId_callerId: pair }, create: pair, update: {} });
    }
    // Server only. The pusher refreshes the affected peer's controls even when the target was a chat address.
    return { ...await settings(db, me), changedUuid: other.uuid };
  });
}
