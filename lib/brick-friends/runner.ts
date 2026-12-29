import { randomUUID } from 'node:crypto';
import type { BrickConnection, BrickFriendNotice } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { cleanReason, FriendsError } from '@/lib/friends';
import { assertFriends, FRIEND_WAIT_MS, lockPair, validBrick } from './connections';
import { closed, lockAsk, preview, side, statusOf, verifyBricks, type Tx } from './asks';
import { asksForTimes, calendarWords, publishedCalendar } from './free-calendar';

const id = z.string().min(1);
export const operation = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('offer'), botId: id, ownerUuid: id, matrixUserId: id,
    roomId: id, eventId: id, friendName: id, question: id }),
  z.strictObject({ action: z.literal('claim') }),
  z.strictObject({ action: z.literal('finish'), id, lease: id, eventId: id }),
  z.strictObject({ action: z.literal('prepare'), id, lease: id, words: z.string().nullable(),
    topic: z.enum(['private', 'availability', 'general']), privateCategory: z.enum(['address', 'money', 'health', 'other']).optional() }),
]);
type Operation = z.infer<typeof operation>;
type Notice = BrickFriendNotice;
const lang = (question: string) => /\p{Script=Arabic}/u.test(question) ? 'ar' : 'en';

// A service call can put a suggestion in the owner's own chat. There is no service
// operation for creating an ask, accepting an invitation, editing or approving words.
async function offer(tx: Tx, input: Extract<Operation, { action: 'offer' }>) {
  const none = { offerId: null };
  const { botId, ownerUuid, matrixUserId, eventId, roomId, question } = input;
  if (cleanReason(question) !== question || /[\ud800-\udfff]/u.test(question)) return none;
  const me = await tx.user.findFirst({ where: { uuid: ownerUuid, matrixChatId: matrixUserId, isGuest: false }, select: { id: true } });
  if (!me) return none;
  const people = await tx.user.findMany({
    where: { isGuest: false, name: { equals: input.friendName, mode: 'insensitive' }, OR: [
      { friendships1: { some: { user2Id: me.id, status: 'accepted' } } },
      { friendships2: { some: { user1Id: me.id, status: 'accepted' } } },
    ] },
    select: { id: true, name: true, defaultBrick: { select: { botId: true } } },
  });
  if (people.length !== 1) return none;
  const friend = people[0];
  const pair = await lockPair(tx, me.id, friend.id);
  await assertFriends(tx, me.id, friend.id);
  await validBrick(tx, me.id, botId);
  const conn = await tx.brickConnection.findFirst({ where: { ...pair, endedAt: null, acceptedAt: { not: null } } });
  const target = conn ? side(conn, me.id).theirs : friend.defaultBrick?.botId;
  const brick = target ? await tx.bot.findFirst({ where: { id: target, ownerId: friend.id, enabled: true, roomId: null, deletedAt: null }, select: { name: true } }) : null;
  const previous = await tx.brickFriendOffer.findUnique({ where: { ownerId_eventId: { ownerId: me.id, eventId } } });
  if (previous && (previous.brickId !== botId || previous.roomId !== roomId || previous.friendId !== friend.id || previous.question !== question)) closed();
  const saved = previous ?? await tx.brickFriendOffer.create({
    data: { ownerId: me.id, friendId: friend.id, brickId: botId, roomId, eventId, question,
      expiresAt: new Date(Date.now() + FRIEND_WAIT_MS), notices: { create: { kind: 'offer' } } },
  });
  return { offerId: saved.id, friendName: friend.name, brickName: brick?.name ?? null, connected: !!conn };
}

async function recipient(tx: Tx, ownerId: string, botId: string | null) {
  if (!botId) return null;
  const person = await tx.user.findFirst({
    where: { id: ownerId, isGuest: false, bricks: { some: { id: botId, roomId: null, enabled: true, deletedAt: null, goneAt: null } } },
    select: { matrixChatId: true, name: true },
  });
  return person ? { botId, matrixUserId: person.matrixChatId, ownerName: person.name ?? undefined } : null;
}

async function originalRoom(tx: Tx, c: BrickConnection, me: string, key: string, botId: string) {
  const original = await tx.brickFriendOffer.findFirst({
    where: { id: key, ownerId: me, brickId: botId, friendId: side(c, me).them },
    select: { roomId: true },
  });
  return original?.roomId;
}

async function payload(tx: Tx, n: Notice, now: Date) {
  if (n.offerId) {
    const o = await tx.brickFriendOffer.findUnique({ where: { id: n.offerId } });
    if (!o || o.dismissed || o.expiresAt <= now) return null;
    await assertFriends(tx, o.ownerId, o.friendId);
    const to = await recipient(tx, o.ownerId, o.brickId);
    return to && { ...to, kind: 'offer', askId: o.id, roomId: o.roomId, locale: lang(o.question) };
  }
  const ask = n.askId ? await tx.brickFriendAsk.findUnique({ where: { id: n.askId } }) : null;
  const connectionId = ask?.connectionId ?? n.connectionId;
  if (!connectionId) return null;
  const c = await tx.brickConnection.findUnique({ where: { id: connectionId } });
  if (!c || (c.endedAt && !(n.kind === 'expired' && c.endedAt >= c.expiresAt))) return null;
  await assertFriends(tx, c.user1Id, c.user2Id);
  if (!ask) {
    const expiry = n.kind === 'expired';
    if (c.acceptedAt || (expiry ? now < c.expiresAt : c.refusedAt || now >= c.expiresAt)) return null;
    const owner = expiry ? c.requestedById : side(c, c.requestedById).them;
    const to = await recipient(tx, owner, side(c, owner).mine);
    return to && { ...to, kind: 'request', askId: c.id, locale: lang(c.firstQuestion),
      roomId: expiry ? await originalRoom(tx, c, owner, c.requestKey, to.botId) : undefined };
  }
  const draft = n.kind === 'draft';
  const owner = draft ? side(c, ask.askerId).them : ask.askerId;
  const { mine, share } = side(c, owner);
  const to = await recipient(tx, owner, mine);
  const status = statusOf(ask, now).status;
  if (!to || ask.stoppedAt || (n.kind === 'result' ? status === 'waiting' : status !== 'waiting')) return null;
  const common = { ...to, kind: n.kind, askId: ask.id, locale: lang(ask.question) };
  if (!draft) {
    const key = ask.requestKey === 'first:' + c.id ? c.requestKey : ask.requestKey;
    return { ...common, roomId: await originalRoom(tx, c, owner, key, to.botId) };
  }
  if (ask.quiet || share === 'never' || !ask.openKey) return null;
  const calendar = asksForTimes(ask.question, to.ownerName ?? null) ? await publishedCalendar(tx, to.botId, now) : null;
  const availability = calendar ? { ...calendar.data, free: calendar.data.free.filter(x => x.end <= ask.expiresAt.toISOString()) } : undefined;
  return { ...common, question: ask.question, availability };
}

// GitHub requeues an unclaimed job after 60 seconds.
// https://docs.github.com/en/actions/reference/runners/self-hosted-runners#routing-precedence-for-self-hosted-runners
const LEASE_MS = 60 * 1000;

async function claim(tx: Tx) {
  const now = new Date();
  // Lock one outbox row, not a connection. No network operations while locked.
  const [next] = await tx.$queryRaw<{id:string}[]>`
    SELECT id FROM brick_friend_notices WHERE done_at IS NULL AND due_at <= ${now}
      AND (lease_until IS NULL OR lease_until <= ${now})
      ORDER BY COALESCE(lease_until, due_at), id LIMIT 1 FOR UPDATE SKIP LOCKED`;
  if (!next) return { job: null };
  const n = await tx.brickFriendNotice.findUniqueOrThrow({ where: next });
  const details = await payload(tx, n, now).catch(error => {
    if (error instanceof FriendsError) return null;
    throw error;
  });
  if (!details) {
    await tx.brickFriendNotice.update({ where: next, data: { doneAt: now } });
    return { job: null, more: true };
  }
  const lease = randomUUID();
  await tx.brickFriendNotice.update({ where: next, data: { lease, leaseUntil: new Date(now.getTime() + LEASE_MS) } });
  // Even without a Matrix address an in-app decision still has to become available.
  return { job: { ...details, id: next.id, lease } };
}

async function leased(tx: Tx, id: string, lease: string) {
  await tx.$queryRaw`SELECT id FROM brick_friend_notices WHERE id = ${id} FOR UPDATE`;
  const row = await tx.brickFriendNotice.findFirst({ where: { id, lease, leaseUntil: { gt: new Date() }, doneAt: null } });
  return row ?? closed();
}

async function prepare(tx: Tx, command: Extract<Operation, { action: 'prepare' }>) {
  const { id, lease } = command;
  const start = await tx.brickFriendNotice.findFirst({ where: { id, lease, kind: 'draft' }, include: { ask: true } });
  if (!start?.ask) closed();
  const { c, row } = await lockAsk(tx, start.ask.askerId, start.ask.id);
  await leased(tx, id, lease);
  const owner = side(c, row.askerId).them;
  const who = side(c, owner);
  const finish = async () => {
    await tx.brickFriendNotice.update({ where: { id }, data: { doneAt: new Date() } });
    return { post: false };
  };
  if (!row.openKey || row.stoppedAt || row.quiet || who.share === 'never' || row.expiresAt <= new Date()) return finish();
  await verifyBricks(tx, c, row);
  // A retry after a lost Matrix acknowledgement must not overwrite a person's edit.
  if (row.digest) return { post: true };
  const { name } = await tx.user.findUniqueOrThrow({ where: { id: owner }, select: { name: true } });
  const availability = asksForTimes(row.question, name);
  const calendar = availability && who.mine ? await publishedCalendar(tx, who.mine) : null;
  const times = calendar ? calendarWords(calendar.data, lang(row.question) === 'ar', row.expiresAt) : null;
  const general = /^(can we talk\?|هل يمكننا التحدث؟)$/i.test(row.question) && command.topic === 'general';
  // No arbitrary worker text in an availability draft, even before personal approval.
  const draft = availability ? times : general ? command.words : null;
  const topic = availability ? 'availability' : general ? 'general' : 'private';
  const category = topic === 'private' ? command.privateCategory ?? 'other' : null;
  const automatic = !!times && who.share === 'free';
  const now = new Date();
  if (now >= row.expiresAt) return finish();
  await tx.brickFriendAsk.update({
    where: { id: row.id },
    data: { ...preview(row.id, row.revision + 1, draft), topic, category,
      calendarSeal: times ? calendar?.seal : null,
      ...(automatic ? { answer: times, sentAt: now, automatic, openKey: null } : {}) },
  });
  return automatic ? finish() : { post: true };
}

export async function run(command: Operation) {
  return prisma.$transaction(async tx => {
    switch (command.action) {
      case 'offer': return offer(tx, command);
      case 'claim': return claim(tx);
      case 'prepare': return prepare(tx, command);
      case 'finish': {
        const { id, lease, eventId } = command;
        const previous = await tx.brickFriendNotice.findFirst({ where: { id, lease, eventId } });
        if (!previous?.doneAt) {
          await leased(tx, id, lease);
          await tx.brickFriendNotice.update({ where: { id }, data: { eventId, doneAt: new Date() } });
        }
        return { ok: true };
      }
    }
  });
}
