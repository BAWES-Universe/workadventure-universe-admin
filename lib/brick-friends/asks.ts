import { createHash, randomUUID } from 'node:crypto';
import type { BrickConnection, BrickFriendAsk, Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { cleanReason, FriendsError } from '@/lib/friends';
import { assertFriends, lockedConnection, validBrick, FRIEND_WAIT_MS } from './connections';
import { freeTimes, hasFreeCalendar, readSeal, stillFree, zoneOf, type FreeTimes } from './free-calendar';

export type Tx = Prisma.TransactionClient;
export function unavailable(): never { throw new FriendsError('unavailable', 404); }
export function closed(): never { throw new FriendsError('not_open', 409); }

const id = z.string().min(1);
const words = z.string().refine(s => !!s.trim() && !/[\u0000\ud800-\udfff]/u.test(s));
export const askAction = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('ask'), connectionId: id, requestKey: z.uuid(), question: words }),
  z.strictObject({ action: z.literal('dismiss'), id }),
  z.strictObject({ action: z.literal('stop'), id }),
  z.strictObject({ action: z.literal('decline'), id }),
  z.strictObject({ action: z.literal('edit'), id, digest: id, words }),
  z.strictObject({ action: z.literal('send'), id, digest: id, words, remember: z.boolean().optional() }),
]);
type Action = z.infer<typeof askAction>;

// Include the revision even for A → B → A, so the old tap never approves the new preview.
export function preview(id: string, revision: number, draft: string | null) {
  const digest = createHash('sha256').update(JSON.stringify([id, revision, draft]), 'utf8').digest('hex');
  return { digest, revision, draft };
}

export function statusOf(row: BrickFriendAsk, now: Date) {
  if (row.answer !== null) return { status: 'answered' as const, words: row.answer };
  if (row.stoppedAt || row.expiresAt <= now) return { status: 'no-answer' as const };
  return { status: 'waiting' as const };
}

export function side(c: BrickConnection, me: string) {
  if (me !== c.user1Id && me !== c.user2Id) unavailable();
  const first = c.user1Id === me;
  return {
    them: first ? c.user2Id : c.user1Id,
    mine: first ? c.brick1Id : c.brick2Id,
    theirs: first ? c.brick2Id : c.brick1Id,
    share: first ? c.share1 : c.share2,
  };
}

export async function verifyBricks(tx: Tx, c: BrickConnection, ask?: BrickFriendAsk) {
  if (!c.acceptedAt || c.endedAt || !c.liveKey) closed();
  const one = await validBrick(tx, c.user1Id, c.brick1Id);
  const two = await validBrick(tx, c.user2Id, c.brick2Id);
  if (ask && (one.aiAssignmentRev !== ask.rev1 || two.aiAssignmentRev !== ask.rev2)) closed();
  return [one.aiAssignmentRev, two.aiAssignmentRev];
}

async function open(tx: Tx, me: string, command: Extract<Action, { action: 'ask' }>) {
  const { question, requestKey, connectionId } = command;
  if (cleanReason(question) !== question) throw new FriendsError('invalid_question', 400);
  const c = await lockedConnection(tx, me, connectionId);
  const previous = await tx.brickFriendAsk.findUnique({ where: { askerId_requestKey: { askerId: me, requestKey } } });
  if (previous) {
    if (previous.question !== question || previous.connectionId !== connectionId) closed();
    return { id: previous.id };
  }
  const [rev1, rev2] = await verifyBricks(tx, c);
  const now = new Date();
  const openKey = c.liveKey!;
  await tx.brickFriendAsk.updateMany({ where: { openKey, expiresAt: { lte: now } },
    data: { openKey: null, draft: null, digest: null, calendarSeal: null } });
  if (await tx.brickFriendAsk.findUnique({ where: { openKey } })) closed();
  return tx.brickFriendAsk.create({
    data: { askerId: me, connectionId, requestKey, question, rev1, rev2, openKey, createdAt: now,
      expiresAt: new Date(now.getTime() + FRIEND_WAIT_MS) },
    select: { id: true },
  });
}

export async function lockAsk(tx: Tx, me: string, id: string) {
  const initial = await tx.brickFriendAsk.findUnique({ where: { id }, select: { connectionId: true } });
  if (!initial) unavailable();
  const c = await lockedConnection(tx, me, initial.connectionId);
  const row = await tx.brickFriendAsk.findUnique({ where: { id } });
  if (!row || row.connectionId !== c.id) unavailable();
  return { c, row };
}

/**
 * Times that came from a calendar are read again at Send, before any row is locked: an event may have
 * arrived since the person saw them.
 */
async function recheck(me: string, command: Extract<Action, { action: 'send' }>) {
  const row = await prisma.brickFriendAsk.findFirst({
    where: { id: command.id, sentAt: null, openKey: { not: null }, digest: command.digest, calendarSeal: { not: null } },
    include: { connection: true },
  });
  if (!row?.calendarSeal || row.askerId === me || (me !== row.connection.user1Id && me !== row.connection.user2Id)) return null;
  const { mine } = side(row.connection, me);
  const [person, zone, askerZone] = await Promise.all([
    prisma.user.findUnique({ where: { id: me }, select: { name: true } }),
    zoneOf(prisma, me),
    zoneOf(prisma, row.askerId),
  ]);
  const fresh = mine && person?.name && zone ? await freeTimes({
    botId: mine, name: person.name, zone, askerZone, arabic: /\p{Script=Arabic}/u.test(row.question),
    asked: readSeal(row.calendarSeal).asked, callId: `friend-times-send:${row.id}:${randomUUID()}`,
  }) : null;
  return { seal: row.calendarSeal, fresh, same: !!fresh && stillFree(row.calendarSeal, fresh) };
}

export async function changeAsk(me: string, command: Action) {
  const checked: { seal: string; fresh: FreeTimes | null; same: boolean } | null =
    command.action === 'send' ? await recheck(me, command) : null;
  const result = await prisma.$transaction(async tx => {
    if (command.action === 'ask') return open(tx, me, command);
    const { id } = command;
    if (command.action === 'dismiss') {
      const offer = await tx.brickFriendOffer.findFirst({ where: { id, ownerId: me } });
      if (!offer) unavailable();
      await assertFriends(tx, me, offer.friendId);
      return tx.brickFriendOffer.update({ where: { id }, data: { dismissed: true }, select: { id: true } });
    }
    const { c, row } = await lockAsk(tx, me, id);
    const who = side(c, me);
    if ((command.action === 'stop') !== (row.askerId === me)) unavailable();
    const write = (data: Prisma.BrickFriendAskUpdateInput) =>
      tx.brickFriendAsk.update({ where: { id }, data, select: { id: true } });
    if (command.action === 'stop') {
      if (row.stoppedAt) return { id };
      if (row.sentAt || row.expiresAt <= new Date()) closed();
      return write({ openKey: null, stoppedAt: new Date(), draft: null, digest: null, calendarSeal: null });
    }
    if (row.sentAt) {
      if (command.action === 'send' && !row.automatic && row.digest === command.digest
          && row.answer === command.words && row.remembered === !!command.remember) return { id };
      closed();
    }
    if (!row.openKey || row.stoppedAt || row.expiresAt <= new Date()) closed();
    if (command.action === 'decline') {
      return write({ quiet: true, draft: null, digest: null, calendarSeal: null });
    }
    if (row.quiet || who.share === 'never' || row.topic === 'private' || row.digest !== command.digest) closed();
    await verifyBricks(tx, c, row);
    if (command.action === 'edit') {
      return write({ ...preview(id, row.revision + 1, command.words), calendarSeal: null });
    }
    if (command.action !== 'send' || row.draft === null || row.draft !== command.words ||
        preview(id, row.revision, row.draft).digest !== command.digest) closed();
    if (row.calendarSeal) {
      if (checked?.seal !== row.calendarSeal) closed();
      if (!checked.same) {
        // The old times can't go. Show what is free now, for the person to read and send again.
        await write({ ...preview(id, row.revision + 1, checked.fresh?.words ?? null), calendarSeal: checked.fresh?.seal ?? null });
        return timesChanged;
      }
    }
    if (command.remember) {
      if (row.topic !== 'availability' || !row.calendarSeal || !who.mine || !(await hasFreeCalendar(tx, who.mine))) closed();
      await tx.brickConnection.update({ where: { id: c.id }, data: c.user1Id === me ? { share1: 'free' } : { share2: 'free' } });
    }
    const sentAt = new Date();
    if (sentAt >= row.expiresAt) closed();
    return write({ answer: row.draft, sentAt, openKey: null, remembered: !!command.remember });
  });
  if ('timesChanged' in result) throw new FriendsError('times_changed', 409);
  return result;
}

const timesChanged = { timesChanged: true } as const;

// Friendship and both kinds of Block are read in the same snapshot as the record.
// An End keeps history, but does not entitle an ex-friend to keep polling.
export const friendFilter = (me: string) => ({
  isGuest: false, OR: [
    { friendships1: { some: { user2Id: me, status: 'accepted' } } },
    { friendships2: { some: { user1Id: me, status: 'accepted' } } },
  ],
  playerBlocks: { none: { blockedId: me } }, blockedByPlayers: { none: { blockerId: me } },
});
function accessible(me: string) {
  return { OR: [{ user1Id: me, user2: friendFilter(me) }, { user2Id: me, user1: friendFilter(me) }] };
}

export async function askerStatus(me: string, id: string) {
  const row = await prisma.brickFriendAsk.findFirst({ where: { id, askerId: me, connection: accessible(me) } });
  if (!row) unavailable();
  return statusOf(row, new Date());
}

export async function listAsks(me: string) {
  return prisma.$transaction(async tx => {
    const now = new Date();
    const offers = await tx.brickFriendOffer.findMany({
      where: { ownerId: me, dismissed: false, expiresAt: { gt: now }, friend: friendFilter(me),
        brick: { ownerId: me, enabled: true, deletedAt: null, roomId: null } },
      select: { id: true, friend: { select: { uuid: true } }, brickId: true, question: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    });
    const rows = await tx.brickFriendAsk.findMany({
      where: { connection: accessible(me) }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      include: { connection: true },
    });
    const asks = [];
    for (const row of rows) {
      const { id, connectionId, question, createdAt, answer, sentAt, automatic } = row;
      const asker = row.askerId === me;
      const role = asker ? 'asker' : 'helper';
      const { status } = statusOf(row, now);
      const shared = { id, connectionId, question, createdAt: createdAt.toISOString(), role, status };
      if (sentAt) {
        asks.push({ ...shared, answer, sentAt: sentAt.toISOString(), automatic });
      } else if (!asker && !row.quiet && row.digest && status === 'waiting' && !row.connection.endedAt) {
        const who = side(row.connection, me);
        const canRemember = !!row.calendarSeal && !!who.mine && (await hasFreeCalendar(tx, who.mine));
        asks.push({ ...shared, preview: { words: row.draft, topic: row.topic, digest: row.digest, canRemember,
          ...(row.category ? { privateCategory: row.category } : {}) } });
      } else {
        asks.push(shared);
      }
    }
    return { offers: offers.map(({ friend, ...o }) => ({ ...o, friendUuid: friend.uuid, createdAt: o.createdAt.toISOString() })), asks };
  }, { isolationLevel: 'RepeatableRead' });
}
