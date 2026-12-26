import { Prisma } from '@prisma/client';
import { prisma } from './db';
import { notifyFriendAccepted, notifyFriendRequest } from './push-messages';
import { parsePlayUri } from './utils';
import { wokaTexturesForMany } from './woka-avatar';
import {
  PEOPLE_PREFERENCE_KEYS,
  SHARE_ROOM_KEY,
  SHARING_KEYS,
  shareRoomFromRows,
  sharePassportFromRows,
  peopleSettingsFromRows,
  type PeopleSettings,
} from './people-settings';

/**
 * Friends between Universe players.
 *
 * One `Friendship` row per pair, stored with user1Id < user2Id so a pair can only exist once.
 * `status` is one of:
 * - `pending`: `requestedById` asked the other person, who has not answered yet.
 * - `ignored`: the other person chose "Not now". The requester still sees it as pending, so nobody is told.
 * - `accepted`: friends.
 * - `blocked`: `requestedById` blocked the other person. Only the blocker can undo it.
 *
 * Two kinds of Block stop friend requests: the People list one (`blocked` above) and the everyday one from a person's
 * card or a chat (`PlayerBlock`, which leaves a friendship as it is). The blocked person is never told: their request
 * looks sent (`HeldFriendRequest`) and the other person gets nothing.
 */
export type FriendshipStatus = 'pending' | 'ignored' | 'accepted' | 'blocked';

/** How a pair looks from one side. */
export type Relationship =
  | 'none'
  | 'friends'
  | 'request_sent'
  | 'request_received'
  | 'blocked_by_me'
  | 'blocked_by_them';

export type FriendAction =
  | 'request'
  | 'accept'
  | 'ignore'
  | 'cancel'
  | 'remove'
  | 'block'
  | 'unblock'
  /** The everyday Block and its undo: only friend requests are Orbit's part of it. */
  | 'block_requests'
  | 'unblock_requests';

export const FRIEND_ACTIONS: readonly FriendAction[] = [
  'request', 'accept', 'ignore', 'cancel', 'remove', 'block', 'unblock', 'block_requests', 'unblock_requests',
];

/** Most requests one person can have waiting at once, so nobody can spray requests. */
export const MAX_OPEN_REQUESTS = 50;

/** A visit this recent to the same world counts as sharing it. */
export const SHARED_WORLD_VISIT_DAYS = 30;

export const SEARCH_MIN_LENGTH = 2;
export const SEARCH_MAX_LENGTH = 64;
export const SEARCH_LIMIT = 20;

const OPEN_REQUEST: FriendshipStatus[] = ['pending', 'ignored'];

/** The pair's ids in storage order. */
export function orderedPair(a: string, b: string): { user1Id: string; user2Id: string } {
  return a < b ? { user1Id: a, user2Id: b } : { user1Id: b, user2Id: a };
}

export interface FriendshipRow {
  user1Id: string;
  user2Id: string;
  status: string;
  requestedById: string | null;
}

/** How `row` looks to `meId`. A missing row is `none`. */
export function relationshipFor(meId: string, row: FriendshipRow | null | undefined): Relationship {
  if (!row) return 'none';
  const mine = row.requestedById === meId;
  switch (row.status) {
    case 'accepted':
      return 'friends';
    case 'blocked':
      return mine ? 'blocked_by_me' : 'blocked_by_them';
    case 'pending':
    case 'ignored':
      return mine ? 'request_sent' : 'request_received';
    default:
      return 'none';
  }
}

function otherId(meId: string, row: FriendshipRow): string {
  return row.user1Id === meId ? row.user2Id : row.user1Id;
}

/** The database, or the transaction one pair's change runs in. */
type Db = Prisma.TransactionClient;

/** Thrown for a refused action; routes turn it into `{ error: code }` with `status`. */
export class FriendsError extends Error {
  constructor(public readonly code: string, public readonly status: number) {
    super(code);
  }
}

export interface Account {
  id: string;
  uuid: string;
  name: string | null;
  matrixChatId: string | null;
}

/** A signed-in, non-guest user by WorkAdventure uuid, or null. */
export async function findAccount(uuid: string): Promise<Account | null> {
  const user = await prisma.user.findUnique({
    where: { uuid },
    select: { id: true, uuid: true, name: true, matrixChatId: true, isGuest: true },
  });
  if (!user || user.isGuest) return null;
  return { id: user.id, uuid: user.uuid, name: user.name, matrixChatId: user.matrixChatId };
}

/**
 * The same, by chat address. For the everyday Block made in a chat: the game knows the person by it even while they are
 * away. A person's account id never starts with "@". Nothing keeps two accounts from holding one address (older claims
 * were not checked), so it answers every holder: a Block then stops them all, never the wrong one only.
 */
export async function findAccountsByChatId(chatId: string): Promise<Account[]> {
  const users = await prisma.user.findMany({
    where: { matrixChatId: chatId, isGuest: false },
    select: { id: true, uuid: true, name: true, matrixChatId: true },
  });
  return users.map((user) => ({ id: user.id, uuid: user.uuid, name: user.name, matrixChatId: user.matrixChatId }));
}

/** The acting player. Friends are for signed-in players only. */
export async function requireAccount(uuid: string | null | undefined): Promise<Account> {
  if (!uuid) throw new FriendsError('userUuid is required', 400);
  const account = await findAccount(uuid);
  if (!account) throw new FriendsError('sign_in_required', 403);
  return account;
}

export async function loadPeopleSettings(userId: string): Promise<PeopleSettings> {
  return (await loadPeopleSettingsFor([userId])).get(userId)!;
}

/** Settings for several users in one query. Every id gets an entry, with defaults where nothing is stored. */
export async function loadPeopleSettingsFor(userIds: string[], db: Db = prisma): Promise<Map<string, PeopleSettings>> {
  const rows = userIds.length === 0 ? [] : await db.userPreference.findMany({
    where: { userId: { in: userIds }, key: { in: [...Object.values(PEOPLE_PREFERENCE_KEYS), ...SHARING_KEYS] } },
    select: { userId: true, key: true, value: true },
  });
  const result = new Map<string, PeopleSettings>();
  for (const id of userIds) result.set(id, peopleSettingsFromRows(rows.filter((row) => row.userId === id)));
  return result;
}

export async function savePeopleSettings(userId: string, changes: Partial<PeopleSettings>): Promise<PeopleSettings> {
  const { friendsSeeLocation, ...direct } = changes;
  // The game's "Friends see where I am" switch is one reading of Sharing's room choice: off is no one; on from off
  // is everyone, and from friends or everyone it leaves the choice as it was.
  if (friendsSeeLocation !== undefined) {
    const rows = await prisma.userPreference.findMany({ where: { userId, key: { in: [...SHARING_KEYS] } }, select: { key: true, value: true } });
    const current = shareRoomFromRows(rows);
    const next = friendsSeeLocation ? (current === 'nobody' ? 'everyone' : current) : 'nobody';
    if (next !== current || !rows.some((row) => row.key === SHARE_ROOM_KEY)) {
      await prisma.userPreference.upsert({
        where: { userId_key: { userId, key: SHARE_ROOM_KEY } },
        create: { userId, key: SHARE_ROOM_KEY, value: next },
        update: { value: next },
      });
    }
  }
  const writes = (Object.keys(direct) as (keyof typeof direct)[]).map((field) => {
    const key = PEOPLE_PREFERENCE_KEYS[field];
    const value = direct[field] as Prisma.InputJsonValue;
    return prisma.userPreference.upsert({
      where: { userId_key: { userId, key } },
      create: { userId, key, value },
      update: { value },
    });
  });
  if (writes.length > 0) await prisma.$transaction(writes);
  return loadPeopleSettings(userId);
}

/**
 * For each of `otherIds`, the name of a world it shares with `meId`: both members of it, or both visited it
 * in the last SHARED_WORLD_VISIT_DAYS days. Ids with nothing in common are missing from the map.
 */
export async function sharedWorldNames(meId: string, otherIds: string[], db: Db = prisma): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (otherIds.length === 0) return result;
  const ids = [meId, ...otherIds];

  const memberships = await db.worldMember.findMany({
    where: { userId: { in: ids } },
    select: { userId: true, worldId: true, world: { select: { name: true } } },
  });
  matchWorlds(meId, memberships, result);
  if (result.size === otherIds.length) return result;

  const since = new Date(Date.now() - SHARED_WORLD_VISIT_DAYS * 24 * 60 * 60 * 1000);
  const visits = await db.roomAccess.findMany({
    where: { userId: { in: ids }, accessedAt: { gte: since } },
    select: { userId: true, worldId: true, world: { select: { name: true } } },
    distinct: ['userId', 'worldId'],
  });
  matchWorlds(meId, visits, result);
  return result;
}

/** Whether both accounts are members of one world. Unlike sharedWorldNames, recent visits do not count. */
export async function sharesMemberWorld(meId: string, otherId: string): Promise<boolean> {
  const rows = await prisma.worldMember.findMany({
    where: { userId: { in: [meId, otherId] } },
    select: { userId: true, worldId: true },
  });
  const mine = new Set(rows.filter((row) => row.userId === meId).map((row) => row.worldId));
  return rows.some((row) => row.userId === otherId && mine.has(row.worldId));
}

function matchWorlds(
  meId: string,
  rows: ReadonlyArray<{ userId: string | null; worldId: string; world: { name: string } }>,
  result: Map<string, string>,
) {
  const mine = new Map<string, string>();
  for (const row of rows) if (row.userId === meId) mine.set(row.worldId, row.world.name);
  for (const row of rows) {
    if (!row.userId || row.userId === meId || result.has(row.userId)) continue;
    const name = mine.get(row.worldId);
    if (name !== undefined) result.set(row.userId, name);
  }
}

async function findPair(aId: string, bId: string, db: Db = prisma) {
  return db.friendship.findUnique({
    where: { user1Id_user2Id: orderedPair(aId, bId) },
    select: { id: true, user1Id: true, user2Id: true, status: true, requestedById: true },
  });
}

/** A Woka as the game takes it: { id, url } per layer, bottom first. Empty when there is none to show. */
export type WokaLayers = { id: string; url: string }[];

export interface FriendsList {
  friends: {
    uuid: string;
    name: string | null;
    /** Only friends get it: it is how the game opens a direct chat, and it is built from the person's email. */
    chatId: string | null;
    characterTextures: WokaLayers;
    shareLocation: boolean;
    since: string | null;
    /** When they last entered a room, or null when they hide where they are. */
    lastSeenAt: string | null;
  }[];
  /** Requests carry the person's Woka layers and never their chat ID, which is built from their email. */
  incoming: { uuid: string; name: string | null; characterTextures: WokaLayers; sharedWorld: string | null; requestedAt: string }[];
  outgoing: { uuid: string; name: string | null; characterTextures: WokaLayers; sentAt: string }[];
  blocked: { uuid: string; name: string | null }[];
  /** Whom you blocked the everyday way, so the game keeps them blocked after a reload. */
  requestBlocked: string[];
  /** When this list was read (ms). An unblock says it back: it lifts only a Block stored before that. */
  readAt: number;
}

/** Everything the People panel needs about `me`'s friends, alphabetical by name. Hidden ("Not now") requests are left out. */
export async function listFriends(me: Account): Promise<FriendsList> {
  // Before the reads: a Block stored while they run counts as not seen. In turn with the Blocks being stored, since one
  // that has its time but is not there to be read yet would count as seen
  const readAt = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${blocksOf(me)}, 0))`;
    return Date.now();
  });
  const rows = await prisma.friendship.findMany({
    where: { OR: [{ user1Id: me.id }, { user2Id: me.id }] },
    select: { user1Id: true, user2Id: true, status: true, requestedById: true, createdAt: true, acceptedAt: true },
  });
  const [held, blocks] = await Promise.all([
    prisma.heldFriendRequest.findMany({ where: { fromId: me.id }, select: { toId: true, createdAt: true } }),
    prisma.playerBlock.findMany({ where: { blockerId: me.id, kind: { in: BLOCKING } }, select: { blockedId: true, kind: true } }),
  ]);
  const otherIds = [...new Set([...rows.map((row) => otherId(me.id, row)), ...held.map((one) => one.toId), ...blocks.map((one) => one.blockedId)])];
  const users = otherIds.length === 0 ? [] : await prisma.user.findMany({
    where: { id: { in: otherIds }, isGuest: false },
    select: { id: true, uuid: true, name: true, matrixChatId: true },
  });
  const byId = new Map(users.map((user) => [user.id, user]));

  const friendRows = rows.filter((row) => row.status === 'accepted');
  const incomingRows = rows.filter((row) => row.status === 'pending' && row.requestedById !== me.id);
  const friendIds = friendRows.map((row) => otherId(me.id, row));
  const settings = await loadPeopleSettingsFor(friendIds);
  const lastSeen = await lastRoomEntries(friendIds.filter((id) => settings.get(id)?.friendsSeeLocation !== false));
  const shared = await sharedWorldNames(me.id, incomingRows.map((row) => otherId(me.id, row)));
  // Never fails the list: someone without a Woka here is drawn with the game's default one.
  const drawn = rows.filter((row) => relationshipFor(me.id, row) !== 'blocked_by_me' && relationshipFor(me.id, row) !== 'blocked_by_them');
  const drawnIds = [...new Set([...drawn.map((row) => otherId(me.id, row)), ...held.map((one) => one.toId)])];
  const wokas = await wokaTexturesForMany(drawnIds).catch(() => new Map<string, WokaLayers>());

  const list: FriendsList = { friends: [], incoming: [], outgoing: [], blocked: [], requestBlocked: [], readAt };
  // Your own People list Blocks of people who blocked you first: nothing else of that pair is shown
  const alsoBlocked = new Set(blocks.filter((one) => one.kind === 'person').map((one) => one.blockedId));
  for (const one of blocks) {
    const user = byId.get(one.blockedId);
    if (!user) continue;
    if (one.kind === 'person') list.blocked.push({ uuid: user.uuid, name: user.name });
    else list.requestBlocked.push(user.uuid);
  }
  // A request that reached the pair's row from someone under your everyday Block (an older Orbit sent it) is not shown
  const requestsBlocked = new Set(blocks.filter((one) => one.kind === 'requests').map((one) => one.blockedId));
  for (const row of rows) {
    const id = otherId(me.id, row);
    const user = byId.get(id);
    if (!user || alsoBlocked.has(id)) continue;
    const relationship = relationshipFor(me.id, row);
    if (relationship === 'friends') {
      list.friends.push({
        uuid: user.uuid,
        name: user.name,
        chatId: user.matrixChatId,
        characterTextures: wokas.get(id) ?? [],
        shareLocation: settings.get(id)?.friendsSeeLocation ?? true,
        since: row.acceptedAt?.toISOString() ?? null,
        lastSeenAt: lastSeen.get(id)?.toISOString() ?? null,
      });
    } else if (relationship === 'request_received' && row.status === 'pending' && !requestsBlocked.has(id)) {
      list.incoming.push({
        uuid: user.uuid,
        name: user.name,
        characterTextures: wokas.get(id) ?? [],
        sharedWorld: shared.get(id) ?? null,
        requestedAt: row.createdAt.toISOString(),
      });
    } else if (relationship === 'request_sent') {
      list.outgoing.push({ uuid: user.uuid, name: user.name, characterTextures: wokas.get(id) ?? [], sentAt: row.createdAt.toISOString() });
    } else if (relationship === 'blocked_by_me') {
      list.blocked.push({ uuid: user.uuid, name: user.name });
    }
  }
  // A held request looks like any other one you sent
  for (const one of held) {
    const user = byId.get(one.toId);
    const relationship = relationshipFor(me.id, rows.find((row) => otherId(me.id, row) === one.toId));
    if (!user || alsoBlocked.has(one.toId) || relationship === 'friends' || relationship === 'blocked_by_me') continue;
    if (list.outgoing.some((sent) => sent.uuid === user.uuid)) continue;
    list.outgoing.push({ uuid: user.uuid, name: user.name, characterTextures: wokas.get(one.toId) ?? [], sentAt: one.createdAt.toISOString() });
  }
  const byName = (a: { name: string | null }, b: { name: string | null }) =>
    (a.name ?? '').localeCompare(b.name ?? '', undefined, { sensitivity: 'base' });
  list.friends.sort(byName);
  list.incoming.sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
  list.outgoing.sort(byName);
  list.blocked.sort(byName);
  return list;
}

/** Each user's latest room entry. */
async function lastRoomEntries(userIds: string[]): Promise<Map<string, Date>> {
  const result = new Map<string, Date>();
  if (userIds.length === 0) return result;
  const rows = await prisma.roomAccess.groupBy({
    by: ['userId'],
    where: { userId: { in: userIds } },
    _max: { accessedAt: true },
  });
  for (const row of rows) if (row.userId && row._max.accessedAt) result.set(row.userId, row._max.accessedAt);
  return result;
}

export const MAX_PLACES = 50;

export interface PlaceNames {
  universe: string;
  world: string;
  room: string;
}

/** Display names for room links, for showing where friends are. Unknown or malformed links map to null. */
export async function placeNames(playUris: string[]): Promise<Record<string, PlaceNames | null>> {
  const result: Record<string, PlaceNames | null> = {};
  const slugs = new Map<string, { universe: string; world: string; room: string }>();
  for (const playUri of new Set(playUris)) {
    result[playUri] = null;
    try {
      // The link's path is percent-encoded ("caf%C3%A9"); parsePlayUri gives the slugs as typed ("café").
      slugs.set(playUri, parsePlayUri(playUri));
    } catch {
      // Not a Universe room link (a /_/ or /~/ map), or a malformed one: no names to show.
    }
  }
  if (slugs.size === 0) return result;

  const rooms = await prisma.room.findMany({
    where: {
      OR: [...slugs.values()].map(({ universe, world, room }) => ({
        slug: room,
        world: { slug: world, universe: { slug: universe } },
      })),
    },
    select: { slug: true, name: true, world: { select: { slug: true, name: true, universe: { select: { slug: true, name: true } } } } },
  });
  for (const [playUri, wanted] of slugs) {
    const found = rooms.find((room) =>
      room.slug === wanted.room && room.world.slug === wanted.world && room.world.universe.slug === wanted.universe);
    if (found) result[playUri] = { universe: found.world.universe.name, world: found.world.name, room: found.name };
  }
  return result;
}

/** Applies `action` from `me` towards `target` and returns how the pair looks afterwards. `chosenAt`: see chooseEveryday. */
export async function applyFriendAction(me: Account, target: Account, action: FriendAction, chosenAt?: Date, from?: ChoiceFrom): Promise<Relationship> {
  if (me.id === target.id) throw new FriendsError('cannot_friend_yourself', 400);
  // Sent only once the change is kept
  const notices: (() => void)[] = [];
  // One change at a time for a pair: what one reads, a cancel, an accept or a Block of the other side cannot change under it
  const change = () =>
    prisma.$transaction(async (db) => {
      notices.length = 0;
      const { user1Id, user2Id } = orderedPair(me.id, target.id);
      await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`friends:${user1Id}:${user2Id}`}, 0))`;
      return runAction(db, me, target, action, notices, chosenAt, from);
    });
  let result: Relationship;
  try {
    result = await change();
  } catch (error) {
    // The pair's row appeared from elsewhere: act on it instead.
    if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) throw error;
    result = await change();
  }
  for (const notify of notices) notify();
  if (result !== 'none' && result !== 'blocked_by_them') return result;
  return (await heldRequest(me.id, target.id)) ? 'request_sent' : 'none';
}

function heldRequest(fromId: string, toId: string, db: Db = prisma) {
  return db.heldFriendRequest.findUnique({ where: { fromId_toId: { fromId, toId } }, select: { createdAt: true } });
}

/** Keeps `fromId`'s waiting request on their own screen, as they sent it, where `toId` no longer sees it. */
async function hold(db: Db, fromId: string, toId: string): Promise<void> {
  const row = await db.friendship.findUnique({
    where: { user1Id_user2Id: orderedPair(fromId, toId) },
    select: { status: true, requestedById: true, createdAt: true },
  });
  if (!row || row.requestedById !== fromId || !OPEN_REQUEST.includes(row.status as FriendshipStatus)) return;
  await db.heldFriendRequest.upsert({
    where: { fromId_toId: { fromId, toId } },
    create: { fromId, toId, createdAt: row.createdAt },
    update: {},
  });
}

/** `requests`: the everyday Block. `person`: a People list Block of someone who blocked you first (the pair's row is theirs). */
/** 'requests_lifted' is no Block: it keeps when the everyday one was lifted, so an older Block that arrives late does not put it back. */
type BlockKind = 'requests' | 'person' | 'requests_lifted';

/** The kinds that are a Block. */
const BLOCKING: BlockKind[] = ['requests', 'person'];

/** A device sends a choice it could not get through for no longer than this, so a lift is noted no longer. */
const LIFT_NOTED_MS = 31 * 24 * 60 * 60 * 1000;

/** What a choice says about its place among the others, beyond when it was made. */
export interface ChoiceFrom {
  /** The browser it was made in, and that browser's count of choices: one browser's own choices are ordered by it. */
  device?: string;
  seq?: number;
  /** `readAt` of the list its maker was looking at. */
  seen?: Date;
}

/** The turn that storing an everyday choice takes, and reading a list waits for. */
const blocksOf = (me: Account) => `everyday-blocks:${me.id}`;

/** The browsers a pair's row remembers the counts of: the latest ones, so it cannot grow without end. */
const BROWSERS_KEPT = 100;

/** The counts a row holds, with this choice's. */
function countsWith(rows: { counts: unknown }[], { device, seq }: ChoiceFrom): Record<string, number> {
  const all = new Map<string, number>();
  const add = (name: string, count: unknown) => typeof count === 'number' && all.set(name, Math.max(count, all.get(name) ?? 0));
  for (const row of rows) for (const [name, count] of Object.entries((row.counts ?? {}) as Record<string, unknown>)) add(name, count);
  if (device !== undefined) add(device, seq);
  return Object.fromEntries([...all].sort(([, a], [, b]) => b - a).slice(0, BROWSERS_KEPT));
}

/**
 * The everyday Block or its lifting. A choice Orbit hears late (another tab or device had not got through, or its answer was
 * lost and it is sent again) is refused when it cannot be the later one, and where that cannot be told the Block stays:
 * - one browser's choices go by its own count, whatever the clocks and the road between say. One heard before changes
 *   nothing, also when another browser lifted that Block since;
 * - a lift takes off a Block of its own browser alone, or one stored before the list its maker had was read. One made
 *   meanwhile, a tie and an app that says neither leave it, and the person looks again and chooses again;
 * - and a Block is refused only when a lift is noted as made after it. `chosenAt` is when it was made, the epoch when that
 *   is not known; without it the choice is being made now.
 */
async function chooseEveryday(db: Db, me: Account, target: Account, block: boolean, chosenAt: Date | undefined, from: ChoiceFrom = {}): Promise<void> {
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${blocksOf(me)}, 0))`;
  const pair = { blockerId: me.id, blockedId: target.id };
  const [kind, other]: BlockKind[] = block ? ['requests', 'requests_lifted'] : ['requests_lifted', 'requests'];
  const at = chosenAt ?? new Date();
  const rows = await db.playerBlock.findMany({
    where: { ...pair, kind: { in: [kind, other] } },
    select: { kind: true, createdAt: true, device: true, counts: true, writtenAt: true },
  });
  const { device, seq, seen } = from;
  const heard = countsWith(rows, {});
  const opposite = rows.find((row) => row.kind === other);
  const same = rows.find((row) => row.kind === kind);

  if (device !== undefined && seq !== undefined && Object.hasOwn(heard, device) && seq <= heard[device]) {
    if (opposite) throw new FriendsError('superseded', 409);
    return;
  }
  if (opposite && !(device !== undefined && opposite.device === device)) {
    const stands = block ? !(chosenAt && opposite.createdAt > chosenAt) : seen !== undefined && opposite.writtenAt < seen;
    if (!stands) throw new FriendsError('superseded', 409);
  }

  // A lift is known to be later than the list its maker had, and no more: a Block chosen since then is not refused for it
  const made = !block && seen && seen < at ? seen : at;
  const row = {
    createdAt: same && same.createdAt > made ? same.createdAt : made,
    device: !same || same.device === (device ?? null) ? (device ?? null) : null,
    counts: countsWith(rows, from),
    writtenAt: new Date(),
  };
  await db.playerBlock.upsert({ where: { blockerId_blockedId_kind: { ...pair, kind } }, create: { ...pair, kind, ...row }, update: row });
  if (opposite) await db.playerBlock.deleteMany({ where: { ...pair, kind: other } });
  await db.playerBlock.deleteMany({ where: { blockerId: me.id, kind: 'requests_lifted', createdAt: { lt: new Date(Date.now() - LIFT_NOTED_MS) } } });
}

async function keepBlock(db: Db, me: Account, target: Account, kind: BlockKind): Promise<void> {
  const key = { blockerId: me.id, blockedId: target.id, kind };
  await db.playerBlock.upsert({ where: { blockerId_blockedId_kind: key }, create: key, update: {} });
}

async function hasBlock(blockerId: string, blockedId: string, kind?: BlockKind, db: Db = prisma): Promise<boolean> {
  return !!(await db.playerBlock.findFirst({ where: { blockerId, blockedId, kind: kind ?? { in: BLOCKING } }, select: { kind: true } }));
}

async function runAction(db: Db, me: Account, target: Account, action: FriendAction, notices: (() => void)[], chosenAt?: Date, from?: ChoiceFrom): Promise<Relationship> {
  const pair = orderedPair(me.id, target.id);
  const row = await findPair(me.id, target.id, db);
  const current = (await hasBlock(me.id, target.id, 'person', db)) ? 'blocked_by_me' : relationshipFor(me.id, row);

  switch (action) {
    case 'request': {
      if (current === 'friends') return current;
      if (current === 'blocked_by_me') throw new FriendsError('blocked', 403);
      if (current === 'request_sent') return current;
      if (current === 'request_received') return accept(db, me, target, notices);

      const blocked =
        current === 'blocked_by_them' || (await hasBlock(target.id, me.id, undefined, db));
      // They asked while you blocked them and you ask now: that makes you friends
      if (!blocked) {
        const waiting = await heldRequest(target.id, me.id, db);
        if (waiting) {
          await db.friendship.create({
            data: { ...pair, status: 'accepted', requestedById: target.id, acceptedAt: new Date() },
          });
          // Yours too, where you had both asked while blocked
          await db.heldFriendRequest.deleteMany({ where: { OR: [{ fromId: target.id, toId: me.id }, { fromId: me.id, toId: target.id }] } });
          notices.push(() => notifyFriendAccepted(target, me));
          return 'friends';
        }
      }
      // Your own held request answers as a waiting one does
      if (await heldRequest(me.id, target.id, db)) return 'request_sent';

      // A blocked sender meets the same rules as anyone, so no answer gives the block away
      const settings = (await loadPeopleSettingsFor([target.id], db)).get(target.id)!;
      if (settings.friendRequestsFrom === 'nobody') throw new FriendsError('not_accepting_requests', 403);
      if (settings.friendRequestsFrom === 'shared_world' && !(await sharedWorldNames(me.id, [target.id], db)).has(target.id)) {
        throw new FriendsError('no_shared_world', 403);
      }
      const [open, heldOpen] = await Promise.all([
        db.friendship.count({ where: { requestedById: me.id, status: { in: OPEN_REQUEST } } }),
        db.heldFriendRequest.count({ where: { fromId: me.id } }),
      ]);
      if (open + heldOpen >= MAX_OPEN_REQUESTS) throw new FriendsError('too_many_open_requests', 429);

      if (blocked) {
        await db.heldFriendRequest.create({ data: { fromId: me.id, toId: target.id } });
        return 'request_sent';
      }
      await db.friendship.create({ data: { ...pair, status: 'pending', requestedById: me.id } });
      notices.push(() => notifyFriendRequest(target, me));
      return 'request_sent';
    }
    case 'accept':
      if (current === 'friends') return current;
      if (current !== 'request_received') throw new FriendsError('no_request', 409);
      return accept(db, me, target, notices);
    case 'ignore': {
      const { count } = await db.friendship.updateMany({
        where: { ...pair, status: 'pending', requestedById: target.id },
        data: { status: 'ignored' },
      });
      if (count === 0 && current !== 'request_received') throw new FriendsError('no_request', 409);
      return 'request_received';
    }
    case 'cancel':
      await db.heldFriendRequest.deleteMany({ where: { fromId: me.id, toId: target.id } });
      if (current !== 'request_sent') return current;
      await db.friendship.deleteMany({ where: { ...pair, status: { in: OPEN_REQUEST }, requestedById: me.id } });
      return 'none';
    case 'remove':
      if (current !== 'friends') return current;
      await db.friendship.deleteMany({ where: { ...pair, status: 'accepted' } });
      return 'none';
    case 'block':
      if (current === 'blocked_by_me') return current;
      await db.heldFriendRequest.deleteMany({ where: { fromId: me.id, toId: target.id } });
      // The pair's one row is theirs when they blocked first: yours is kept beside it
      if (current === 'blocked_by_them') {
        await keepBlock(db, me, target, 'person');
        return 'blocked_by_me';
      }
      await hold(db, target.id, me.id);
      if (row) {
        await db.friendship.update({
          where: { id: row.id },
          data: { status: 'blocked', requestedById: me.id, acceptedAt: null },
        });
      } else {
        await db.friendship.create({ data: { ...pair, status: 'blocked', requestedById: me.id } });
      }
      return 'blocked_by_me';
    case 'unblock':
      // Only the People list's own: the everyday Block is lifted where it was made
      await db.playerBlock.deleteMany({ where: { blockerId: me.id, blockedId: target.id, kind: 'person' } });
      if (current !== 'blocked_by_me') return current;
      await db.friendship.deleteMany({ where: { ...pair, status: 'blocked', requestedById: me.id } });
      return 'none';
    case 'block_requests':
      await chooseEveryday(db, me, target, true, chosenAt, from);
      // Waiting requests end: theirs stays on their screen only, yours is taken back
      await hold(db, target.id, me.id);
      await db.friendship.deleteMany({ where: { ...pair, status: { in: OPEN_REQUEST } } });
      await db.heldFriendRequest.deleteMany({ where: { fromId: me.id, toId: target.id } });
      return current === 'friends' || current === 'blocked_by_me' ? current : 'none';
    case 'unblock_requests':
      await chooseEveryday(db, me, target, false, chosenAt, from);
      return current;
  }
}

async function accept(db: Db, me: Account, target: Account, notices: (() => void)[]): Promise<Relationship> {
  const { count } = await db.friendship.updateMany({
    where: { ...orderedPair(me.id, target.id), status: { in: OPEN_REQUEST }, requestedById: target.id },
    data: { status: 'accepted', acceptedAt: new Date() },
  });
  if (count === 0) {
    const now = relationshipFor(me.id, await findPair(me.id, target.id, db));
    if (now !== 'friends') throw new FriendsError('no_request', 409);
  } else {
    notices.push(() => notifyFriendAccepted(target, me));
  }
  return 'friends';
}

/** How the pair really stands: for the server's own decisions. What a person is told is `shownRelationship`. */
export async function relationshipBetween(me: Account, target: Account): Promise<Relationship> {
  if (await hasBlock(me.id, target.id, 'person')) return 'blocked_by_me';
  // Your own stands first: the pair's row holds only the first Block, and yours may be in it when they blocked back
  const standing = relationshipFor(me.id, await findPair(me.id, target.id));
  if (standing === 'blocked_by_me') return standing;
  return (await hasBlock(target.id, me.id, 'person')) ? 'blocked_by_them' : standing;
}

/** For the game's server, which refuses by a block: as the pair really stands, except that a held request reads as sent. */
export async function serverRelationship(me: Account, target: Account): Promise<Relationship> {
  const relationship = await relationshipBetween(me, target);
  return relationship === 'none' && (await heldRequest(me.id, target.id)) ? 'request_sent' : relationship;
}

/** How `me` sees the pair: a block by the other person is never shown, and a held request looks sent. */
export async function shownRelationship(me: Account, target: Account): Promise<Relationship> {
  const relationship = await relationshipBetween(me, target);
  if (relationship === 'friends' || relationship === 'blocked_by_me') return relationship;
  if (await heldRequest(me.id, target.id)) return 'request_sent';
  return relationship === 'blocked_by_them' ? 'none' : relationship;
}

export interface SearchResult {
  uuid: string;
  name: string | null;
  /**
   * Only for a friend: the chat id is built from the person's email, so a stranger or a pending request, either way, gets null.
   * Everyone's Woka comes in `characterTextures` instead.
   */
  chatId: string | null;
  /** Their Woka as the game takes it; empty when they have none to show (the game draws its default). */
  characterTextures: WokaLayers;
  universes: string[];
  relationship: Relationship;
}

/**
 * Players who haven't turned off being findable by name. Blocks in either direction hide the pair from each other.
 * Universes are where the player is a member, at most two, to tell people with the same name apart. They follow the
 * passport rule (see visibleStamps): only public worlds in public universes, and only to the people the player shows
 * their passport to (everyone, or friends and the searcher is one).
 */
export async function searchPeople(me: Account, rawQuery: string): Promise<SearchResult[]> {
  const query = rawQuery.trim();
  if (query.length < SEARCH_MIN_LENGTH || query.length > SEARCH_MAX_LENGTH) {
    throw new FriendsError('query_length', 400);
  }
  const users = await prisma.user.findMany({
    where: {
      isGuest: false,
      id: { not: me.id },
      name: { contains: query, mode: 'insensitive' },
      // Findable unless they switched it off: nothing is stored until someone changes the default.
      NOT: { preferences: { some: { key: PEOPLE_PREFERENCE_KEYS.findableByName, value: { equals: false } } } },
    },
    select: {
      id: true,
      uuid: true,
      name: true,
      matrixChatId: true,
      worldMemberships: {
        where: { world: { isPublic: true, universe: { isPublic: true } } },
        select: { world: { select: { universe: { select: { name: true } } } } },
        take: 10,
      },
      preferences: { where: { key: { in: [...SHARING_KEYS] } }, select: { key: true, value: true } },
    },
    orderBy: { name: 'asc' },
    take: SEARCH_LIMIT * 2,
  });
  if (users.length === 0) return [];

  const rows = await prisma.friendship.findMany({
    where: {
      OR: users.map((user) => ({ user1Id: orderedPair(me.id, user.id).user1Id, user2Id: orderedPair(me.id, user.id).user2Id })),
    },
    select: { user1Id: true, user2Id: true, status: true, requestedById: true },
  });
  const rowFor = new Map(rows.map((row) => [otherId(me.id, row), row]));
  const found = users.map((user) => user.id);
  const [held, blocks] = await Promise.all([
    prisma.heldFriendRequest.findMany({ where: { fromId: me.id, toId: { in: found } }, select: { toId: true } }),
    prisma.playerBlock.findMany({
      where: { kind: 'person', OR: [{ blockerId: me.id, blockedId: { in: found } }, { blockerId: { in: found }, blockedId: me.id }] },
      select: { blockerId: true, blockedId: true },
    }),
  ]);
  const blocked = new Set(blocks.flatMap((one) => [one.blockerId, one.blockedId]));
  const heldFor = new Set(held.map((one) => one.toId));

  // Never fails the search: someone without a Woka here is drawn with the game's default one.
  const wokas = await wokaTexturesForMany(users.map((user) => user.id)).catch(() => new Map<string, WokaLayers>());

  const results: SearchResult[] = [];
  for (const user of users) {
    const standing = relationshipFor(me.id, rowFor.get(user.id));
    if (standing === 'blocked_by_me' || standing === 'blocked_by_them' || blocked.has(user.id)) continue;
    const relationship = standing !== 'friends' && heldFor.has(user.id) ? 'request_sent' : standing;
    const audience = sharePassportFromRows(user.preferences);
    const mayShowPlaces = audience === 'everyone' || (audience === 'friends' && relationship === 'friends');
    const universes = mayShowPlaces
      ? [...new Set(user.worldMemberships.map((m) => m.world.universe.name))].slice(0, 2)
      : [];
    results.push({
      uuid: user.uuid,
      name: user.name,
      chatId: relationship === 'friends' ? user.matrixChatId : null,
      characterTextures: wokas.get(user.id) ?? [],
      universes,
      relationship,
    });
    if (results.length === SEARCH_LIMIT) break;
  }
  return results;
}
