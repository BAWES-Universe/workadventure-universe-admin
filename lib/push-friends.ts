import { randomUUID } from 'node:crypto';
import type { Prisma, PushSend } from '@prisma/client';
import { memberWorldIdsOf } from '@/lib/access-scope';
import { prisma } from '@/lib/db';
import { orderedPair } from '@/lib/friends';
import { bansCoveringWorld } from '@/lib/moderation';
import { SHARING_KEYS, shareRoomFromRows } from '@/lib/people-settings';
import { sendPush, wantsPush, type PushMessage } from '@/lib/push';
import { getActivity, isFront, JUST_LEFT_HOLD_MS } from '@/lib/push-activity';
import { getPushSettings, PUSH_SETTINGS_KEY, readStoredPushSettings } from '@/lib/push-settings';
import { canSeeRoom } from '@/lib/room-visibility';
import { isSuperAdmin } from '@/lib/super-admin';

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
/** One person's reports of going live are acted on this often: the rest would tell nobody anything new. */
export const LIVE_REPORT_EVERY_MS = 60 * 1000;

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

async function areFriends(oneId: string, otherId: string): Promise<boolean> {
  const pair = await prisma.friendship.findUnique({ where: { user1Id_user2Id: orderedPair(oneId, otherId) }, select: { status: true } });
  return pair?.status === 'accepted';
}

/** A Block of either kind, by either of the two: neither is told where the other is. It can leave the friendship as it is. */
async function isBlocked(oneId: string, otherId: string): Promise<boolean> {
  const block = await prisma.playerBlock.findFirst({
    where: { OR: [{ blockerId: oneId, blockedId: otherId }, { blockerId: otherId, blockedId: oneId }] },
    select: { kind: true },
  });
  return block !== null;
}

/** A person who shares their room with someone, or null. */
async function sharingPerson(userId: string): Promise<{ uuid: string; name: string; unnamed: boolean; email: string | null } | null> {
  const person = await prisma.user.findFirst({
    where: { id: userId, isGuest: false },
    select: { uuid: true, name: true, email: true, preferences: { where: { key: { in: [...SHARING_KEYS] } }, select: { key: true, value: true } } },
  });
  if (!person || shareRoomFromRows(person.preferences) === 'nobody') return null;
  return { uuid: person.uuid, name: person.name?.trim() || 'Someone', unnamed: !person.name?.trim(), email: person.email };
}

// As for job notices, the existing one-minute hold outlasts the push timeout and spaces recovery attempts.
const HOLD = JUST_LEFT_HOLD_MS;
const pollMs = 30_000; // Same sweep as lib/workbench/timer.ts.
const lease = (now: Date) => new Date(now.getTime() + HOLD);
const lifetime = (tag: string) => tag.startsWith('friend-live:') ? 15 * 60 : 60 * 60;

function notice(userId: string, tag: string, actorId: string, roomId: string, deviceIds: string[], queuedAt: Date): PushSend {
  return {
    userId, tag, actorId, roomId, deviceIds, queuedAt, acceptedBy: [], attemptedAt: null, sentAt: null,
    noticeId: randomUUID(), claim: randomUUID(), dueAt: lease(queuedAt),
  };
}

function reusable(now: Date, interval: number) {
  const before = new Date(now.getTime() - interval);
  return {
    queuedAt: { lte: before },
    OR: [
      { sentAt: { lte: before } },
      { sentAt: null, OR: [{ attemptedAt: null }, { attemptedAt: { lte: before } }] },
    ],
  };
}

/** A new slot or a previous one outside its interval. The full interval is reserved even if the receipt write fails. */
async function reserve(db: Pick<typeof prisma, 'pushSend'>, slot: PushSend, interval: number): Promise<boolean> {
  const { userId, tag, queuedAt } = slot;
  const renewed = await db.pushSend.updateMany({ where: { userId, tag, ...reusable(queuedAt, interval) }, data: slot });
  if (renewed.count) return true;
  return (await db.pushSend.createMany({ data: [slot], skipDuplicates: true })).count > 0;
}

/** Queue the visit before the room answers. No network delivery is on the room access path. */
export async function friendCameIn(visitorId: string, roomId: string): Promise<PushSend[]> {
  const room = await prisma.room.findUnique({ where: { id: roomId }, select: roomFields });
  if (!room) return [];
  const ownerId = room.world.universe.ownerId;
  const now = new Date();
  if (ownerId === visitorId || !wantsPush(await getPushSettings(ownerId), 'friendInRoom', now)) return [];
  if (!(await areFriends(ownerId, visitorId)) || (await isBlocked(ownerId, visitorId))) return [];
  const visitor = await sharingPerson(visitorId);
  if (!visitor || isFront(await getActivity(ownerId), now) || (await isBanned(ownerId, room))) return [];
  const devices = await prisma.pushDevice.findMany({ where: { userId: ownerId, enabled: true }, select: { id: true } });
  if (!devices.length) return [];
  const row = notice(ownerId, `friend-here:${visitor.uuid}`, visitorId, room.id, devices.map(d => d.id), now);
  return (await reserve(prisma, row, FRIEND_IN_ROOM_EVERY_MS)) ? [row] : [];
}

async function mayEnter(id: string, email: string | null, room: Room) {
  const worlds = await memberWorldIdsOf(id, [room.world.id]);
  return canSeeRoom(room, { id, isSuperAdmin: isSuperAdmin(email) }, worlds) && !(await isBanned(id, room));
}

/** The minute's report and all its destinations commit together, even when the server stops in the middle. */
export async function friendWentLive(broadcasterId: string, slugs: { universe: string; world: string; room: string }): Promise<PushSend[]> {
  const room = await prisma.room.findFirst({
    where: { slug: slugs.room, world: { slug: slugs.world, universe: { slug: slugs.universe } } },
    select: roomFields,
  });
  if (!room) return [];
  const broadcaster = await sharingPerson(broadcasterId);
  if (!broadcaster || !(await mayEnter(broadcasterId, broadcaster.email, room))) return [];
  const now = new Date();
  return prisma.$transaction(async (tx) => {
    const report = { userId: broadcasterId, tag: 'live-report', queuedAt: now, attemptedAt: null, sentAt: null, noticeId: null,
      actorId: null, roomId: null, deviceIds: [], acceptedBy: [], claim: null, dueAt: null };
    if (!(await reserve(tx, report, LIVE_REPORT_EVERY_MS))) return [];
    const rows = await tx.friendship.findMany({
      where: { status: 'accepted', OR: [{ user1Id: broadcasterId }, { user2Id: broadcasterId }] },
      select: { user1Id: true, user2Id: true },
    });
    const ids = rows.map(r => r.user1Id === broadcasterId ? r.user2Id : r.user1Id);
    if (!ids.length) return [];
    const blocks = await tx.playerBlock.findMany({
      where: { OR: [{ blockerId: broadcasterId, blockedId: { in: ids } }, { blockedId: broadcasterId, blockerId: { in: ids } }] },
      select: { blockerId: true, blockedId: true },
    });
    const hidden = new Set(blocks.map(b => b.blockerId === broadcasterId ? b.blockedId : b.blockerId));
    const devices = await tx.pushDevice.findMany({
      where: { userId: { in: ids }, enabled: true },
      select: { id: true, userId: true, user: { select: { preferences: { where: { key: PUSH_SETTINGS_KEY }, select: { value: true } } } } },
    });
    const targets = new Map<string, string[]>();
    for (const { id, userId, user } of devices) {
      if (hidden.has(userId) || !wantsPush(readStoredPushSettings(user.preferences[0]?.value), 'friendLive', now)) continue;
      const target = targets.get(userId) ?? [];
      target.push(id);
      targets.set(userId, target);
    }
    if (!targets.size) return [];
    const tag = `friend-live:${broadcaster.uuid}`;
    await tx.pushSend.deleteMany({ where: { userId: { in: [...targets.keys()] }, tag, ...reusable(now, FRIEND_LIVE_EVERY_MS) } });
    return tx.pushSend.createManyAndReturn({
      data: Array.from(targets, ([userId, devices]) => notice(userId, tag, broadcasterId, room.id, devices, now)),
      skipDuplicates: true,
    });
  });
}

/** Rebuild the message from current records on each attempt. No names, room paths or endpoints in the queue. */
async function messageFor(row: PushSend): Promise<PushMessage | null> {
  const { userId, tag, actorId, roomId, noticeId, queuedAt } = row;
  const expiresAt = queuedAt.getTime() + lifetime(tag) * 1000;
  if (!actorId || !roomId || !noticeId || actorId === userId || expiresAt <= Date.now()) return null;
  const live = tag.startsWith('friend-live:');
  const kind = live ? 'friendLive' : 'friendInRoom';
  if (!wantsPush(await getPushSettings(userId), kind, new Date()) || isFront(await getActivity(userId), new Date())) return null;
  const room = await prisma.room.findUnique({ where: { id: roomId }, select: roomFields });
  const actor = await sharingPerson(actorId);
  if (!room || !actor || tag !== (live ? 'friend-live:' : 'friend-here:') + actor.uuid) return null;
  if (live) {
    const friend = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
    if (!friend || !(await mayEnter(actorId, actor.email, room)) || !(await mayEnter(userId, friend.email, room))) return null;
  } else if (room.world.universe.ownerId !== userId || await isBanned(userId, room) || await isBanned(actorId, room)) return null;
  if (!(await areFriends(userId, actorId)) || await isBlocked(userId, actorId)) return null;
  return {
    title: actor.name, body: live ? `is live in ${room.name}` : `is in your ${room.name}`, tag, url: playPath(room),
    friend: { kind, id: noticeId, expiresAt, roomName: room.name, ...(actor.unnamed ? { unnamed: true } : {}) },
  };
}

async function dispatch(row: PushSend): Promise<void> {
  const { userId, tag, noticeId, claim } = row;
  const where = { userId, tag, noticeId, claim };
  const deviceIds = row.deviceIds.filter(id => !row.acceptedBy.includes(id));
  const message = deviceIds.length ? await messageFor(row) : null;
  let retry = false;
  let lostClaim = false;
  let sent = 0;
  if (message?.friend) {
    sent = await sendPush(userId, message.friend.kind, message, {
      ttl: lifetime(tag),
      deviceIds,
      delivery: {
        current: async () => {
          if (!row.actorId || await isBlocked(userId, row.actorId)) return false;
          // A stop after handoff can lose the acknowledgement. Record the attempt separately
          // so recovery can still replay this id, but cannot free its interval on a later opt-out.
          const now = new Date();
          const held = await prisma.pushSend.updateManyAndReturn({
            where: { ...where, attemptedAt: row.attemptedAt, dueAt: { gt: now } },
            data: { attemptedAt: now }, select: { tag: true },
          });
          lostClaim = held.length === 0;
          return !lostClaim;
        },
        accepted: async id => {
          // Independent receipts survive a stop while another device is still waiting.
          await prisma.pushSend.updateMany({ where, data: { acceptedBy: { push: id }, sentAt: new Date() } });
        },
        retry: () => { retry = true; },
      },
    });
  }
  if (lostClaim) return;
  if (retry) {
    await prisma.pushSend.updateMany({ where, data: { claim: null, dueAt: lease(new Date()) } });
  } else if (sent || row.sentAt || row.attemptedAt || row.queuedAt.getTime() + lifetime(tag) * 1000 <= Date.now()) {
    // A previous attempt may already have reached a device before a stop. Retain its interval
    // without inventing a receipt, so a late recovery cannot open a second slot for this friend.
    await prisma.pushSend.updateMany({ where, data: {
      claim: null, dueAt: null, actorId: null, roomId: null, noticeId: null, deviceIds: [], acceptedBy: [],
    } });
  } else {
    // No destination took it. Allow a future visit or broadcast without waiting the whole interval.
    await prisma.pushSend.deleteMany({ where: { ...where, sentAt: null } });
  }
}

export async function deliverFriendNotices(rows: PushSend[]) {
  for (const row of rows) {
    try {
      await dispatch(row);
    } catch {
      // On any unfinished write the due time still makes the row recoverable.
      console.error('[Push] Could not finish a friend notification.');
    }
  }
}

export async function inBackground(queued: Promise<PushSend[]>): Promise<void> {
  try {
    void deliverFriendNotices(await queued);
  } catch {
    console.error('[Push] Could not queue a friend notification.');
  }
}

/** A single atomic claim. Nodes can drain in parallel and an old attempt cannot retire a newer lease. */
export async function sendNextFriendNotice(): Promise<boolean> {
  const now = new Date();
  const [row] = await prisma.$queryRaw<PushSend[]>`
    WITH next AS (
      SELECT user_id, tag FROM push_sends WHERE due_at <= ${now}
      ORDER BY due_at FOR UPDATE SKIP LOCKED LIMIT 1
    )
    UPDATE push_sends s SET claim = ${randomUUID()}::uuid, due_at = ${lease(now)}
    FROM next WHERE s.user_id = next.user_id AND s.tag = next.tag
    RETURNING s.user_id AS "userId", s.tag, s.queued_at AS "queuedAt", s.attempted_at AS "attemptedAt", s.sent_at AS "sentAt",
      s.claim, s.due_at AS "dueAt", s.actor_id AS "actorId", s.room_id AS "roomId",
      s.device_ids AS "deviceIds", s.accepted_by AS "acceptedBy", s.notice_id AS "noticeId"`;
  if (!row) return false;
  await deliverFriendNotices([row]);
  return true;
}

const timerKey = Symbol.for('universe.friend.notices');
const timers = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;
export function startFriendNotices() {
  if (timers[timerKey]) return;
  let busy = false;
  const drain = async () => {
    if (busy) return;
    busy = true;
    try {
      while (await sendNextFriendNotice()) { /* claim one due notice at a time */ }
    } catch {
      console.error('[Push] Could not check friend notifications.');
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(drain, pollMs);
  timer.unref?.();
  timers[timerKey] = timer;
  void drain();
}
