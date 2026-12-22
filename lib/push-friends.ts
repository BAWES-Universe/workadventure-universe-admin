import { Prisma } from '@prisma/client';
import { memberWorldIdsOf } from '@/lib/access-scope';
import { prisma } from '@/lib/db';
import { orderedPair } from '@/lib/friends';
import { bansCoveringWorld } from '@/lib/moderation';
import { SHARING_KEYS, shareRoomFromRows } from '@/lib/people-settings';
import { sendPush, type PushKind, type PushMessage, type PushOptions } from '@/lib/push';
import { getActivity, isFront } from '@/lib/push-activity';
import { getPushSettings } from '@/lib/push-settings';
import { canSeeRoom } from '@/lib/room-visibility';

/**
 * The two notifications about friends (game #863, both off until switched on): "A friend in your room" goes to the
 * owner of the universe a friend comes into, and "A friend goes live" to the friends of someone who starts a
 * Broadcast. Someone who shares their room with no one causes neither, and neither goes to a person who has Universe
 * in front of them.
 */

/** "Rooms you own · once a day per friend". */
export const FRIEND_IN_ROOM_EVERY_MS = 24 * 60 * 60 * 1000;
/** Going live again after stopping, or a second tab, is the same news. */
export const FRIEND_LIVE_EVERY_MS = 60 * 60 * 1000;

const roomFields = {
  id: true,
  slug: true,
  name: true,
  isPublic: true,
  world: {
    select: { id: true, universeId: true, slug: true, isPublic: true, universe: { select: { slug: true, isPublic: true, ownerId: true } } },
  },
} as const;

type Room = Prisma.RoomGetPayload<{ select: typeof roomFields }>;

/** The game's own path to the room, which is what a tap on the notification opens. */
const playPath = (room: Room) => `/@/${[room.world.universe.slug, room.world.slug, room.slug].map(encodeURIComponent).join('/')}`;

/** A ban that keeps this account out of the room. An address ban cannot be told from here. */
async function isBanned(userId: string, room: Room): Promise<boolean> {
  const ban = await prisma.ban.findFirst({
    where: { AND: [bansCoveringWorld({ id: room.world.id, universeId: room.world.universeId }), { userId }] },
    select: { id: true },
  });
  return ban !== null;
}

/** A person who shares their room with someone, or null. */
async function sharingPerson(userId: string): Promise<{ uuid: string; name: string } | null> {
  const person = await prisma.user.findFirst({
    where: { id: userId, isGuest: false },
    select: { uuid: true, name: true, preferences: { where: { key: { in: [...SHARING_KEYS] } }, select: { key: true, value: true } } },
  });
  if (!person || shareRoomFromRows(person.preferences) === 'nobody') return null;
  return { uuid: person.uuid, name: person.name?.trim() || 'Someone' };
}

/**
 * Sends unless the same tag already reached this person within `everyMs`. The claim is one row, so it holds across
 * restarts and servers. A send that reached no device (quiet hours, none switched on) does not count.
 */
export async function sendPushEvery(everyMs: number, userId: string, kind: PushKind, message: PushMessage, options: PushOptions): Promise<number> {
  const now = new Date();
  const renewed = await prisma.pushSend.updateMany({
    where: { userId, tag: message.tag, sentAt: { lte: new Date(now.getTime() - everyMs) } },
    data: { sentAt: now },
  });
  if (renewed.count === 0) {
    // No row is updated when there is none yet, or when the one there is still recent: only the first creates one.
    const created = await prisma.pushSend.createMany({ data: [{ userId, tag: message.tag, sentAt: now }], skipDuplicates: true });
    if (created.count === 0) return 0;
  }
  const sent = await sendPush(userId, kind, message, options);
  if (sent === 0) await prisma.pushSend.deleteMany({ where: { userId, tag: message.tag, sentAt: now } });
  return sent;
}

/** "Ali · is in your Lobby", to the owner of the universe, when a friend of theirs comes into one of its rooms. */
export async function friendCameIn(visitorId: string, roomId: string): Promise<void> {
  const room = await prisma.room.findUnique({ where: { id: roomId }, select: roomFields });
  if (!room) return;
  const ownerId = room.world.universe.ownerId;
  if (ownerId === visitorId) return;
  // Off unless switched on, so this answers for nearly everyone before anything else is read.
  if (!(await getPushSettings(ownerId)).friendInRoom) return;
  const pair = await prisma.friendship.findUnique({ where: { user1Id_user2Id: orderedPair(ownerId, visitorId) }, select: { status: true } });
  if (pair?.status !== 'accepted') return;
  const visitor = await sharingPerson(visitorId);
  if (!visitor || isFront(await getActivity(ownerId), new Date()) || (await isBanned(ownerId, room))) return;
  await sendPushEvery(
    FRIEND_IN_ROOM_EVERY_MS,
    ownerId,
    'friendInRoom',
    { title: visitor.name, body: `is in your ${room.name}`, tag: `friend-here:${visitor.uuid}`, url: playPath(room) },
    { ttl: 60 * 60 },
  );
}

/** "Noura · is live in Townhall", to the friends who asked for it and can get into that room. */
export async function friendWentLive(broadcasterId: string, slugs: { universe: string; world: string; room: string }): Promise<void> {
  const room = await prisma.room.findFirst({
    where: { slug: slugs.room, world: { slug: slugs.world, universe: { slug: slugs.universe } } },
    select: roomFields,
  });
  if (!room) return;
  // The game says where they are live: only a room they can be in themselves is believed.
  const own = await memberWorldIdsOf(broadcasterId, [room.world.id]);
  if (!canSeeRoom(room, { id: broadcasterId, isSuperAdmin: false }, own) || (await isBanned(broadcasterId, room))) return;
  const broadcaster = await sharingPerson(broadcasterId);
  if (!broadcaster) return;

  const rows = await prisma.friendship.findMany({
    where: { status: 'accepted', OR: [{ user1Id: broadcasterId }, { user2Id: broadcasterId }] },
    select: { user1Id: true, user2Id: true },
  });
  const friendIds = rows.map((row) => (row.user1Id === broadcasterId ? row.user2Id : row.user1Id));
  if (friendIds.length === 0) return;
  const withDevices = await prisma.pushDevice.findMany({
    where: { userId: { in: friendIds }, enabled: true },
    select: { userId: true },
    distinct: ['userId'],
  });

  const message: PushMessage = {
    title: broadcaster.name,
    body: `is live in ${room.name}`,
    tag: `friend-live:${broadcaster.uuid}`,
    url: playPath(room),
  };
  for (const { userId } of withDevices) {
    try {
      if (!(await getPushSettings(userId)).friendLive) continue;
      if (!canSeeRoom(room, { id: userId, isSuperAdmin: false }, await memberWorldIdsOf(userId, [room.world.id]))) continue;
      if (isFront(await getActivity(userId), new Date()) || (await isBanned(userId, room))) continue;
      // Live talks are short: a device that comes online much later is not told.
      await sendPushEvery(FRIEND_LIVE_EVERY_MS, userId, 'friendLive', message, { ttl: 15 * 60 });
    } catch (error) {
      console.error('[Push] Friend live failed:', error instanceof Error ? error.message : 'unknown');
    }
  }
}

/** Runs one of the above without making its caller wait, or fail. */
export function inBackground(sending: Promise<void>): void {
  void sending.catch((error: unknown) => {
    console.error('[Push] Friend notification failed:', error instanceof Error ? error.message : 'unknown');
  });
}
