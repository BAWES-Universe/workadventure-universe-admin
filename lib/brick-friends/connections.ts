import type { Bot, BrickConnection, Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { cleanReason, FriendsError, MAX_OPEN_REQUESTS, orderedPair, type WokaLayers } from '@/lib/friends';
import { wokaTexturesForMany } from '@/lib/woka-avatar';
import { hasFreeCalendar } from './free-calendar';

// Both silence and "Not now" keep the same deadline from the time of the invitation.
// https://docs.github.com/en/organizations/managing-membership-in-your-organization/inviting-users-to-join-your-organization#retrying-or-canceling-expired-invitations
export const FRIEND_WAIT_MS = 7 * 24 * 60 * 60 * 1000;
type Db = Prisma.TransactionClient;

function unavailable(): never {
  throw new FriendsError('unavailable', 404);
}

function stale(): never {
  throw new FriendsError('not_open', 409);
}

/** The very same lock that applyFriendAction takes, even for the everyday Block. */
export async function lockPair(tx: Db, a: string, b: string) {
  if (a === b) unavailable();
  const pair = orderedPair(a, b);
  const key = `friends:${pair.user1Id}:${pair.user2Id}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  return pair;
}

export async function assertFriends(tx: Db, a: string, b: string): Promise<void> {
  const pair = orderedPair(a, b);
  if (a === b || !(await tx.friendship.findFirst({
    where: { ...pair, status: 'accepted', user1: { isGuest: false }, user2: { isGuest: false } },
    select: { id: true },
  }))) unavailable();
  // relationshipBetween alone would miss an everyday Block that preserves the friendship.
  const block = await tx.playerBlock.findFirst({
    where: { OR: [{ blockerId: a, blockedId: b }, { blockerId: b, blockedId: a }] },
    select: { kind: true },
  });
  if (block) unavailable();
}

const live = { roomId: null, deletedAt: null, goneAt: null, enabled: true } as const;

/** Do not make or restore a deleted default. A stored null is never a request to choose again. */
export async function validBrick(tx: Db, ownerId: string, brickId?: string | null): Promise<Bot> {
  const id = brickId === undefined
    ? (await tx.defaultBrick.findUnique({ where: { userId: ownerId } }))?.botId
    : brickId;
  if (!id) unavailable();
  await tx.$queryRaw`SELECT id FROM bots WHERE id = ${id} AND owner_id = ${ownerId} FOR SHARE`;
  const bot = await tx.bot.findFirst({ where: { id, ownerId, ...live } });
  return bot ?? unavailable();
}

/** All decisions bind to the exact connection, never a replacement between the same two people. */
export async function lockedConnection(tx: Db, ownerId: string, id: string): Promise<BrickConnection> {
  const pair = await tx.brickConnection.findFirst({
    where: { id, OR: [{ user1Id: ownerId }, { user2Id: ownerId }] },
    select: { user1Id: true, user2Id: true },
  });
  if (!pair) unavailable();
  await lockPair(tx, pair.user1Id, pair.user2Id);
  await assertFriends(tx, pair.user1Id, pair.user2Id);
  await tx.$queryRaw`SELECT id FROM brick_connections WHERE id = ${id} FOR UPDATE`;
  return (await tx.brickConnection.findFirst({ where: { id, ...pair } })) ?? unavailable();
}

// Only an owner's authenticated tap can create a request. Reuse the invitation-note
// rule (lib/friends.ts, https://www.linkedin.com/help/linkedin/answer/a563153).
// Refuse changed text rather than sending a different question from the one shown.
const value = z.string().min(1);
export const connectionAction = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('request'), friendUuid: value, brickId: value.optional(), question: value, requestKey: z.uuid() }),
  z.strictObject({ action: z.literal('accept'), id: value, brickId: value.optional() }),
  z.strictObject({ action: z.literal('refuse'), id: value }),
  z.strictObject({ action: z.literal('stop'), id: value }),
  z.strictObject({ action: z.literal('share'), id: value, share: z.enum(['ask', 'never', 'free']) }),
  z.strictObject({ action: z.literal('end'), id: value }),
]);
type Action = z.infer<typeof connectionAction>;

async function invite(tx: Db, me: string, command: Extract<Action, { action: 'request' }>) {
  const { question, requestKey } = command;
  if (cleanReason(question) !== question || /[\ud800-\udfff]/u.test(question)) {
    throw new FriendsError('invalid_question', 400);
  }
  const person = await tx.user.findUnique({ where: { uuid: command.friendUuid }, select: { id: true } });
  if (!person) unavailable();
  const them = person.id;
  const { user1Id, user2Id } = await lockPair(tx, me, them);
  await assertFriends(tx, me, them);

  // A sender's requests to different friends share one allowance, including ignored ones.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'brick-invitations:' + me}, 0))`;
  const previous = await tx.brickConnection.findUnique({ where: { requestedById_requestKey: { requestedById: me, requestKey } } });
  if (previous) {
    const expected = me === user1Id ? previous.brick1Id : previous.brick2Id;
    if (previous.user1Id !== user1Id || previous.user2Id !== user2Id || previous.firstQuestion !== question ||
      (command.brickId !== undefined && expected !== command.brickId)) stale();
    return { id: previous.id };
  }
  const now = new Date();
  const liveKey = `${user1Id}:${user2Id}`;
  // Lazy expiry on the next invitation. Listing hides expired requests from the recipient
  // even before this transaction. The sender cannot reset the clock by tapping Stop.
  await tx.brickConnection.updateMany({
    where: { liveKey, acceptedAt: null, expiresAt: { lte: now } },
    data: { endedAt: now, liveKey: null },
  });
  if (await tx.brickConnection.findFirst({
    where: { OR: [{ liveKey }, { user1Id, user2Id, requestedById: me, acceptedAt: null, expiresAt: { gt: now } }] },
    select: { id: true },
  })) stale();
  const waiting = await tx.brickConnection.count({
    where: { requestedById: me, acceptedAt: null, endedAt: null, expiresAt: { gt: now } },
  });
  if (waiting >= MAX_OPEN_REQUESTS) throw new FriendsError('too_many_requests', 429);

  const mine = await validBrick(tx, me, command.brickId);
  // The recipient can pick another Brick before accepting. No action by it is permitted yet.
  const proposed = await tx.bot.findFirst({
    where: { ...live, ownerId: them, defaultBrickOf: { userId: them } }, select: { id: true },
  });
  return tx.brickConnection.create({
    data: {
      user1Id, user2Id, requestedById: me, requestKey, firstQuestion: question,
      brick1Id: me === user1Id ? mine.id : proposed?.id ?? null,
      brick2Id: me === user2Id ? mine.id : proposed?.id ?? null,
      liveKey, createdAt: now, expiresAt: new Date(now.getTime() + FRIEND_WAIT_MS),
    },
    select: { id: true },
  });
}

export async function changeConnection(me: string, command: Action) {
  return prisma.$transaction(async (tx) => {
    if (command.action === 'request') return invite(tx, me, command);
    const { id } = command;
    const row = await lockedConnection(tx, me, id);
    const first = row.user1Id === me;
    const sent = row.requestedById === me;
    const mine = first ? row.brick1Id : row.brick2Id;
    const now = new Date();
    if (row.endedAt) {
      if ((command.action === 'end' && row.acceptedAt) || (command.action === 'stop' && sent && !row.acceptedAt)) return { id };
      stale();
    }
    let data: Prisma.BrickConnectionUncheckedUpdateInput;
    switch (command.action) {
      case 'accept': {
        if (sent || row.refusedAt) stale();
        if (row.acceptedAt) {
          if (command.brickId !== undefined && mine !== command.brickId) stale();
          return { id };
        }
        if (row.expiresAt <= now) stale();
        await validBrick(tx, row.requestedById, first ? row.brick2Id : row.brick1Id);
        const brick = await validBrick(tx, me, command.brickId);
        data = { acceptedAt: now, ...(first ? { brick1Id: brick.id } : { brick2Id: brick.id }) };
        break;
      }
      case 'refuse':
        if (sent || row.acceptedAt || row.expiresAt <= now) stale();
        if (row.refusedAt) return { id };
        data = { refusedAt: now };
        break;
      case 'stop':
        if (!sent || row.acceptedAt || row.expiresAt <= now) stale();
        data = { endedAt: now, liveKey: null };
        break;
      case 'end':
        if (!row.acceptedAt) stale();
        data = { endedAt: now, liveKey: null };
        break;
      case 'share':
        if (!row.acceptedAt) stale();
        if (command.share === 'free') {
          const brick = await validBrick(tx, me, mine);
          if (!(await hasFreeCalendar(tx, brick.id))) throw new FriendsError('calendar_unavailable', 409);
        }
        data = first ? { share1: command.share } : { share2: command.share };
    }
    return tx.brickConnection.update({ where: { id }, data, select: { id: true } });
  });
}

type Label = Pick<Bot, 'id' | 'name' | 'characterTextureId'>;
function label(brick: Label | null | undefined) {
  if (!brick) return null;
  return { id: brick.id, name: brick.name, characterTextureId: brick.characterTextureId };
}

function visibleState(row: BrickConnection, me: string, now: Date) {
  if (row.acceptedAt) return row.endedAt ? 'ended' : 'connected';
  if (row.requestedById === me) {
    if (row.endedAt && row.endedAt < row.expiresAt) return null;
    return row.expiresAt <= now ? 'no-answer' : 'outgoing';
  }
  return row.refusedAt || row.endedAt || row.expiresAt <= now ? null : 'incoming';
}

/** A single consistent read of both sorts of Block, friendship, and the selected Bricks.
 * No reason, policy, key detail or private draft of the other person is projected here.
 */
export async function listConnections(me: string) {
  const { self, friends, bricks, connections } = await prisma.$transaction(async (tx) => {
    const people = await tx.user.findMany({
      where: {
        isGuest: false,
        OR: [
          { id: me },
          {
            OR: [
              { friendships1: { some: { user2Id: me, status: 'accepted' } } },
              { friendships2: { some: { user1Id: me, status: 'accepted' } } },
            ],
            playerBlocks: { none: { blockedId: me } },
            blockedByPlayers: { none: { blockerId: me } },
          },
        ],
      },
      select: { id: true, uuid: true, name: true, matrixChatId: true, defaultBrick: { select: { botId: true } } },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    const byId = new Map(people.map((one) => [one.id, one]));
    const self = byId.get(me);
    if (!self) unavailable();
    const now = new Date();
    const history = await tx.brickConnection.findMany({
      where: { OR: [{ user1Id: me }, { user2Id: me }] },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    const rows = history.flatMap((row) => {
      const first = row.user1Id === me;
      const friend = byId.get(first ? row.user2Id : row.user1Id);
      const status = visibleState(row, me, now);
      return friend && status ? [{ row, first, friend, status }] : [];
    });

    const otherIds = people.flatMap((one) => one.defaultBrick?.botId ? [one.defaultBrick.botId] : []);
    for (const { row, first } of rows) {
      const id = first ? row.brick2Id : row.brick1Id;
      if (id) otherIds.push(id);
    }
    const publicBricks = await tx.bot.findMany({
      where: { ...live, id: { in: otherIds } },
      select: { id: true, name: true, ownerId: true, characterTextureId: true },
    });
    const labels = new Map(publicBricks.map((one) => [one.id, one]));
    const friendBrick = (owner: string, id?: string | null) => {
      const brick = id ? labels.get(id) : null;
      return brick?.ownerId === owner ? label(brick) : null;
    };
    const mine = await tx.bot.findMany({
      where: { ...live, ownerId: me },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true, characterTextureId: true, aiProviderRef: true },
    });
    const own = new Map(mine.map((one) => [one.id, one]));
    const keys = await tx.botsAiProvider.findMany({ where: { ownerId: me }, select: { providerId: true } });
    const paid = new Set(keys.map((one) => one.providerId));
    const calendars = new Map<string, boolean>();
    const connections = [];
    for (const { row, first, friend, status } of rows) {
      const brickId = first ? row.brick1Id : row.brick2Id;
      const brick = brickId ? own.get(brickId) : undefined;
      if (status === 'connected' && brick && !calendars.has(brick.id)) {
        calendars.set(brick.id, await hasFreeCalendar(tx, brick.id));
      }
      connections.push({
        id: row.id, status, friendName: friend.name, friendUuid: friend.uuid,
        brickId, brickName: brick?.name ?? null, friendBrick: friendBrick(friend.id, first ? row.brick2Id : row.brick1Id),
        question: row.firstQuestion, createdAt: row.createdAt.toISOString(), acceptedAt: row.acceptedAt?.toISOString() ?? null,
        share: first ? row.share1 : row.share2,
        calendar: !!brick && status === 'connected' && calendars.get(brick.id) === true,
        ownKey: !!brick?.aiProviderRef && paid.has(brick.aiProviderRef),
      });
    }
    const friends = people.filter((one) => one.id !== me).map((one) => ({
      ...one, brick: friendBrick(one.id, one.defaultBrick?.botId),
    }));
    const bricks = mine.map(({ id, name, characterTextureId }) => ({
      id, name, characterTextureId, isDefault: id === self.defaultBrick?.botId,
    })).sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
    return { self, friends, bricks, connections };
  }, { isolationLevel: 'RepeatableRead' });

  // A missing outfit never hides a decision, just as on the People page.
  const avatars = await wokaTexturesForMany([me, ...friends.map((one) => one.id)]).catch(() => new Map<string, WokaLayers>());
  const person = (one: typeof self) => ({
    uuid: one.uuid, name: one.name, chatId: one.matrixChatId, characterTextures: avatars.get(one.id) ?? [],
  });
  return { self: person(self), bricks, friends: friends.map((one) => ({ ...person(one), brick: one.brick })), connections };
}
