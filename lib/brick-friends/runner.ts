import { randomUUID } from 'node:crypto';
import type { BrickConnection, BrickFriendNotice } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { cleanReason, FriendsError } from '@/lib/friends';
import { assertFriends, FRIEND_WAIT_MS, lockPair, validBrick } from './connections';
import { closed, friendFilter, lockAsk, preview, side, statusOf, verifyBricks, type Tx } from './asks';
import { freeTimes, period, zoneOf, type FreeTimes } from './free-calendar';
import { mentionsTime, privateTopic } from './private';
import { listMyMemory, rememberingOf } from '@/lib/bot-memory-person';

const id = z.string().min(1);
export const operation = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('offer'), botId: id, ownerUuid: id, matrixUserId: id,
    roomId: id, eventId: id, friendName: id, question: id }),
  z.strictObject({ action: z.literal('claim') }),
  z.strictObject({ action: z.literal('finish'), id, lease: id, eventId: id }),
  z.strictObject({ action: z.literal('prepare'), id, lease: id, words: z.string().nullable(),
    topic: z.enum(['private', 'availability', 'general']), privateCategory: z.enum(['address', 'money', 'health', 'other']).optional(),
    times: period.optional() }),
]);
type Operation = z.infer<typeof operation>;
type Notice = BrickFriendNotice;
const lang = (question: string) => /\p{Script=Arabic}/u.test(question) ? 'ar' : 'en';

const spoken = (name: string) => name.normalize('NFKC').trim().toLowerCase().split(/\s+/);

/** The friends a name fits: those with exactly that name, else those whose name holds all of its words. */
export function named<T extends { name: string | null }>(friends: T[], name: string): T[] {
  const asked = spoken(name);
  const exact = friends.filter(f => f.name && spoken(f.name).join(' ') === asked.join(' '));
  if (exact.length) return exact;
  return friends.filter(f => f.name && asked.every(word => spoken(f.name!).includes(word)));
}

// A service call can put a suggestion in the owner's own chat. There is no service
// operation for creating an ask, accepting an invitation, editing or approving words.
async function offer(tx: Tx, input: Extract<Operation, { action: 'offer' }>) {
  const none = { offerId: null };
  const { botId, ownerUuid, matrixUserId, eventId, roomId, question } = input;
  if (cleanReason(question) !== question || /[\ud800-\udfff]/u.test(question)) return none;
  const me = await tx.user.findFirst({ where: { uuid: ownerUuid, matrixChatId: matrixUserId, isGuest: false }, select: { id: true } });
  if (!me) return none;
  const friends = await tx.user.findMany({
    where: friendFilter(me.id),
    select: { id: true, name: true, defaultBrick: { select: { botId: true } } },
  });
  const people = named(friends, input.friendName);
  // Never a guess: with none, or more than one, the Brick says so or asks which.
  if (people.length !== 1) return people.length ? { ...none, matches: people.map(p => p.name).slice(0, 5) } : none;
  const friend = people[0];
  const pair = await lockPair(tx, me.id, friend.id);
  // The friendship may have changed while this waited for the pair lock: answer as for an unknown name.
  try {
    await assertFriends(tx, me.id, friend.id);
  } catch (error) {
    if (error instanceof FriendsError) return none;
    throw error;
  }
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
  const asker = await tx.user.findUnique({ where: { id: ask.askerId }, select: { uuid: true } });
  const zone = await zoneOf(tx, owner);
  // The day in the answering person's zone, so "Thursday" and "this week" mean theirs.
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: zone ?? 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: zone ?? 'UTC', weekday: 'long' }).format(now);
  return { ...common, question: ask.question, askerUuid: asker?.uuid, today: `${weekday} ${today}`, ownerId: owner, drafted: !!ask.digest };
}

/**
 * What the Brick already knows from its own person, for a draft that person reads before it goes. Anything
 * about an address, money or health is left out, so it never reaches the draft.
 */
async function known(botId: string, ownerId: string) {
  const who = await rememberingOf(ownerId);
  if (!who) return [];
  const { items } = await listMyMemory(botId, who);
  return items
    .map(item => (item.label ? `${item.label.replace(/_/g, ' ')}: ${item.value}` : `${item.kind}: ${item.value}`).slice(0, 200))
    .filter(line => !privateTopic(line))
    .slice(0, 50);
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

type Prepare = Extract<Operation, { action: 'prepare' }>;

/**
 * Free times for a question about time, read from the answering Brick's calendar. The calendar is another
 * company's server, so this runs before the transaction, never while rows are locked.
 */
async function timesFor(command: Prepare): Promise<FreeTimes | null> {
  if (command.topic !== 'availability' || !command.times) return null;
  const notice = await prisma.brickFriendNotice.findFirst({
    where: { id: command.id, lease: command.lease, leaseUntil: { gt: new Date() }, doneAt: null, kind: 'draft' },
    include: { ask: { include: { connection: true } } },
  });
  const ask = notice?.ask;
  // Already written, stopped, not to be answered or private: nothing is read and nothing is counted.
  if (!ask?.openKey || ask.digest || ask.quiet || ask.stoppedAt || ask.expiresAt <= new Date() || privateTopic(ask.question)) return null;
  const owner = side(ask.connection, ask.askerId).them;
  const who = side(ask.connection, owner);
  if (!who.mine || who.share === 'never') return null;
  const [person, zone, askerZone] = await Promise.all([
    prisma.user.findUnique({ where: { id: owner }, select: { name: true } }),
    zoneOf(prisma, owner),
    zoneOf(prisma, ask.askerId),
  ]);
  if (!person?.name || !zone) return null;
  return freeTimes({
    botId: who.mine, name: person.name, zone, askerZone, arabic: lang(ask.question) === 'ar',
    asked: command.times, callId: `friend-times:${ask.id}:${ask.revision}`,
  });
}

async function prepare(tx: Tx, command: Prepare, times: FreeTimes | null) {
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
  const words = command.words?.trim() || null;
  // The check here and the Brick's own answer: either one is enough to make it private.
  const category = privateTopic(row.question)
    ?? (command.topic === 'private' ? command.privateCategory ?? 'other'
      : command.topic === 'general' && words ? privateTopic(words) : null);
  const topic = category ? 'private' : command.topic;
  // Words a model wrote are only ever a draft. A free-times answer is only the one built here from the calendar.
  const draft = topic === 'availability' ? times?.words ?? null
    : topic === 'general' && words && words.length <= MAX_DRAFT ? words : null;
  const sealed = topic === 'availability' ? times : null;
  const automatic = !!sealed && who.share === 'free' && command.times?.only === true && mentionsTime(row.question);
  const now = new Date();
  if (now >= row.expiresAt) return finish();
  await tx.brickFriendAsk.update({
    where: { id: row.id },
    data: { ...preview(row.id, row.revision + 1, draft), topic, category,
      calendarSeal: sealed?.seal ?? null,
      ...(automatic ? { answer: draft, sentAt: now, automatic, openKey: null } : {}) },
  });
  return automatic ? finish() : { post: true };
}

// A short note, not a letter: one chat message a person reads in full before sending.
const MAX_DRAFT = 1000;

export async function run(command: Operation) {
  const times = command.action === 'prepare' ? await timesFor(command) : null;
  const result = await prisma.$transaction(async tx => {
    switch (command.action) {
      case 'offer': return offer(tx, command);
      case 'claim': return claim(tx);
      case 'prepare': return prepare(tx, command, times);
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
  const job = result && 'job' in result ? result.job : null;
  if (job && 'ownerId' in job) {
    const { ownerId, ...details } = job;
    return { job: { ...details, known: await known(details.botId, ownerId).catch(() => []) } };
  }
  return result;
}
