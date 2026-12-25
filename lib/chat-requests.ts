import { Prisma } from '@prisma/client';
import { blockedWith, reachableBy } from './contact';
import { getContactLimits } from './contact-limits';
import { prisma } from './db';
import { findAccount, FriendsError, loadPeopleSettings, sharedWorldNames, type Account } from './friends';
import { notifyChatRequest } from './push-messages';
import { wokaTexturesForMany } from './woka-avatar';

/**
 * One message to someone you may not write to yet (lib/contact.ts says who that is). It waits here until they accept,
 * ignore or block: no chat between the two exists before that, and neither is told the other's chat address.
 *
 * - `pending`: waiting for an answer.
 * - `ignored`: gone from the receiver's list for good. The sender still sees it as waiting, so nobody is told, and sending
 *   it again after taking it back doesn't bring it up again.
 * - `accepted`: the two may write to each other (reachableBy) until one blocks the other. The message goes out as the first
 *   one of their chat, from one of the sender's devices, which says so when it is in there.
 *
 * It is words only: no links, and nothing attached. How long, how many and how often: lib/contact-limits.ts. A block deletes
 * what is between them (lib/friends.ts).
 */

/** The endings most links that go around have, for one written without https:// or www. */
const LINK_ENDINGS =
  'ac|ae|ai|app|biz|bh|buzz|cc|cfd|click|club|co|com|cyou|dev|eu|fun|gg|gl|help|icu|info|io|ir|iq|jo|kw|lb|link|live|lol|ly|me|mobi|monster|net|om|one|online|org|page|ph|pro|ps|pw|qa|quest|rest|ru|sa|sbs|shop|site|space|store|su|support|tech|tk|to|today|top|tr|tv|uk|us|vip|website|win|work|world|ws|xyz|zip';
const LINK = new RegExp(`\\b[a-z][a-z0-9+.-]*://|\\bwww\\.|(?<![\\w@.-])(?:[a-z0-9-]+\\.)+(?:${LINK_ENDINGS})(?![\\w-])`, 'i');
/** Whether a first message has a link in it. An email address is not one. */
export const hasLink = (text: string): boolean => LINK.test(text);

/** A device that took the message to put it in the chat, and was then closed, loses it after this long. */
export const DELIVERY_LEASE_MS = 2 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

export type ChatRequestAnswer = 'accept' | 'ignore' | 'takeBack' | 'deliver' | 'delivered' | 'release';
export const CHAT_REQUEST_ANSWERS: readonly ChatRequestAnswer[] = ['accept', 'ignore', 'takeBack', 'deliver', 'delivered', 'release'];

const personSelect = { select: { id: true, uuid: true, name: true, matrixChatId: true } } satisfies { select: Prisma.UserSelect };

const nameOf = (person: { name: string | null }) => person.name?.trim() || 'Someone';

/** Everything about messages that ask to chat, from one side: the game shows them on top of Chats. */
export async function listChatRequests(me: Account) {
  const rows = await prisma.chatRequest.findMany({
    where: {
      OR: [
        { toId: me.id, status: 'pending', takenBackAt: null },
        { fromId: me.id, status: { in: ['pending', 'ignored'] }, takenBackAt: null },
        { fromId: me.id, status: 'accepted', deliveredAt: null },
      ],
    },
    select: { id: true, fromId: true, toId: true, text: true, status: true, createdAt: true, from: personSelect, to: personSelect },
    orderBy: { createdAt: 'desc' },
  });
  const other = (row: (typeof rows)[number]) => (row.fromId === me.id ? row.to : row.from);
  const blocked = await blockedWith(me.id, rows.map((row) => other(row).id));
  const shown = rows.filter((row) => !blocked.has(other(row).id));
  const incoming = shown.filter((row) => row.toId === me.id);
  const mine = shown.filter((row) => row.fromId === me.id);
  const [wokas, worlds, limits] = await Promise.all([
    wokaTexturesForMany([...new Set(shown.map((row) => other(row).id))]),
    sharedWorldNames(me.id, [...new Set(incoming.map((row) => row.fromId))]),
    getContactLimits(),
  ]);
  const waiting = (row: (typeof rows)[number]) => {
    const person = other(row);
    return {
      id: row.id,
      uuid: person.uuid,
      name: nameOf(person),
      text: row.text,
      at: row.createdAt.toISOString(),
      woka: (wokas.get(person.id) ?? []).map((layer) => layer.url),
    };
  };
  return {
    incoming: incoming.map((row) => ({ ...waiting(row), sharedWorld: worlds.get(row.fromId) ?? null })),
    asked: mine.filter((row) => row.status !== 'accepted').map(waiting),
    accepted: mine.flatMap((row) =>
      row.status === 'accepted' && row.to.matrixChatId
        ? [{ id: row.id, uuid: row.to.uuid, name: nameOf(row.to), chatId: row.to.matrixChatId }]
        : [],
    ),
    /** The longest a first message can be, for the box it is written in. */
    longest: limits.requestCharacters,
  };
}

/** Sends the one message `me` may send to someone they can't write to yet. */
export async function askToChat(me: Account, toUuid: string, message: string): Promise<{ id: string }> {
  const text = message.trim();
  if (text === '') throw new FriendsError('text_required', 400);
  const limits = await getContactLimits();
  if (text.length > limits.requestCharacters) throw new FriendsError('text_too_long', 400);
  if (hasLink(text)) throw new FriendsError('no_links', 400);
  const to = await findAccount(toUuid);
  if (!to) throw new FriendsError('person_not_found', 404);
  if (to.id === me.id) throw new FriendsError('cannot_ask_yourself', 400);

  const pair = await prisma.friendship.findFirst({
    where: {
      status: 'blocked',
      OR: [
        { user1Id: me.id, user2Id: to.id },
        { user1Id: to.id, user2Id: me.id },
      ],
    },
    select: { requestedById: true },
  });
  // Being blocked reads like a person who takes no messages.
  if (pair) throw new FriendsError(pair.requestedById === me.id ? 'blocked' : 'not_accepting_requests', 403);
  if ((await reachableBy(me.id, [to.id])).has(to.id)) throw new FriendsError('reachable', 409);
  const settings = await loadPeopleSettings(to.id);
  if (
    !to.matrixChatId ||
    settings.friendRequestsFrom === 'nobody' ||
    (settings.friendRequestsFrom === 'shared_world' && !(await sharedWorldNames(me.id, [to.id])).has(to.id))
  ) {
    throw new FriendsError('not_accepting_requests', 403);
  }

  const { id, again } = await prisma.$transaction(async (tx) => {
    // One at a time for each sender, so the limits hold when many are sent at once.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`chat-request:${me.id}`}, 0))`;
    const theirs = await tx.chatRequest.findUnique({ where: { fromId_toId: { fromId: to.id, toId: me.id } }, select: { status: true, takenBackAt: true } });
    // They wrote first: the answer to that is Accept.
    if (theirs?.status === 'pending' && !theirs.takenBackAt) throw new FriendsError('asked_you', 409);
    const before = await tx.chatRequest.findUnique({ where: { fromId_toId: { fromId: me.id, toId: to.id } }, select: { id: true, takenBackAt: true, asks: true } });
    if (before && !before.takenBackAt) throw new FriendsError('already_asked', 409);
    if (before && before.asks >= limits.asksPerPerson) throw new FriendsError('not_accepting_requests', 403);
    const open = await tx.chatRequest.count({
      where: {
        fromId: me.id,
        OR: [{ status: { in: ['pending', 'ignored'] }, takenBackAt: null }, { createdAt: { gte: new Date(Date.now() - DAY_MS) } }],
      },
    });
    if (open >= limits.requestsWaiting) throw new FriendsError('too_many_open_requests', 429);
    if (!before) {
      const made = await tx.chatRequest.create({ data: { fromId: me.id, toId: to.id, text }, select: { id: true } });
      return { id: made.id, again: false };
    }
    // The status stays: once ignored, it doesn't come up again.
    const sent = await tx.chatRequest.update({
      where: { id: before.id },
      data: { text, createdAt: new Date(), takenBackAt: null, asks: { increment: 1 } },
      select: { id: true, status: true },
    });
    return { id: sent.id, again: sent.status !== 'pending' };
  });
  if (!again) notifyChatRequest(to, me);
  return { id };
}

const gone = () => new FriendsError('no_request', 409);

/** What `me` does about a message: the receiver accepts or ignores it, the sender takes it back or puts it in the chat. */
export async function answerChatRequest(me: Account, id: string, answer: ChatRequestAnswer): Promise<Record<string, unknown>> {
  const row = await prisma.chatRequest.findUnique({
    where: { id },
    select: { id: true, fromId: true, toId: true, text: true, status: true, takenBackAt: true, from: personSelect, to: personSelect },
  });
  const receiving = answer === 'accept' || answer === 'ignore';
  if (!row || (receiving ? row.toId : row.fromId) !== me.id) throw new FriendsError('no_request', 404);
  const other = receiving ? row.from : row.to;
  if ((await blockedWith(me.id, [other.id])).size > 0) throw gone();

  switch (answer) {
    case 'accept': {
      if (!other.matrixChatId) throw new FriendsError('no_chat', 409);
      // Taken back a moment ago: there is nothing to accept any more.
      const { count } = await prisma.chatRequest.updateMany({
        where: { id, status: { in: ['pending', 'ignored'] }, takenBackAt: null },
        data: { status: 'accepted', acceptedAt: new Date() },
      });
      if (count === 0 && row.status !== 'accepted') throw gone();
      return { chatId: other.matrixChatId };
    }
    case 'ignore': {
      const { count } = await prisma.chatRequest.updateMany({ where: { id, status: 'pending' }, data: { status: 'ignored' } });
      if (count === 0 && row.status !== 'ignored') throw gone();
      return { ignored: true };
    }
    case 'takeBack': {
      const { count } = await prisma.chatRequest.updateMany({
        where: { id, status: { in: ['pending', 'ignored'] }, takenBackAt: null },
        data: { takenBackAt: new Date(), text: '' },
      });
      if (count === 0 && !row.takenBackAt) throw gone();
      return { takenBack: true };
    }
    case 'deliver': {
      if (!other.matrixChatId) throw new FriendsError('no_chat', 409);
      const { count } = await prisma.chatRequest.updateMany({
        where: {
          id,
          status: 'accepted',
          deliveredAt: null,
          OR: [{ deliveringAt: null }, { deliveringAt: { lt: new Date(Date.now() - DELIVERY_LEASE_MS) } }],
        },
        data: { deliveringAt: new Date() },
      });
      // Another of their devices has it.
      if (count === 0) throw gone();
      return { chatId: other.matrixChatId, text: row.text };
    }
    case 'delivered':
      // It is in the chat now, and is not kept here too.
      await prisma.chatRequest.updateMany({ where: { id, status: 'accepted', deliveredAt: null }, data: { deliveredAt: new Date(), text: '' } });
      return { delivered: true };
    case 'release':
      await prisma.chatRequest.updateMany({ where: { id, status: 'accepted', deliveredAt: null }, data: { deliveringAt: null } });
      return { released: true };
  }
}
