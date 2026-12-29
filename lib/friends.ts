import { Prisma } from '@prisma/client';
import { prisma } from './db';
import { effectiveRules, parseHouseRules, placesAt, reach, strictest } from './house-rules';
import { fetchPresenceSnapshot } from './live-presence';
import { notifyFriendAccepted, notifyFriendRequest } from './push-messages';
import { forgetMet, lockAccounts, lockPair, metWith } from './people-met';
import { parsePlayUri } from './utils';
import { wokaTexturesForMany } from './woka-avatar';
import { visibleStamps } from './passport';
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

/**
 * The most words a friend request carries ("Ask to meet"): the length of a LinkedIn invitation note. Counted in code
 * points, as the column counts them.
 */
export const REASON_MAX_LENGTH = 300;

/**
 * Invisible marks (controls, direction marks, breaks, word joiners and tag characters): they can make words read
 * differently from what was approved. A flag emoji spelled with tags stays, and so do the joiners Arabic and emoji
 * need (U+200C, U+200D).
 */
const FLAG_OR_UNSAFE =
  /(\u{1f3f4}[\u{e0030}-\u{e0039}\u{e0061}-\u{e007a}]{2,6}\u{e007f})|[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\ufeff\u{e0000}-\u{e007f}]/gu;

/**
 * The words sent with a friend request, as one line, or null for none. Too long is refused rather than cut: the person
 * approved exactly these words.
 */
export function cleanReason(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new FriendsError('invalid_reason', 400);
  // Spaces are folded again after the marks go, so cleaning the words twice gives the same words
  const text = value
    .replace(/\s+/g, ' ')
    .replace(FLAG_OR_UNSAFE, (_mark, flag: string | undefined) => flag ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  if ([...text].length > REASON_MAX_LENGTH) throw new FriendsError('reason_too_long', 400);
  return text;
}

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
  // is friends, which is what the switch says, and from friends or everyone it leaves the choice as it was.
  if (friendsSeeLocation !== undefined) {
    const rows = await prisma.userPreference.findMany({ where: { userId, key: { in: [...SHARING_KEYS] } }, select: { key: true, value: true } });
    const current = shareRoomFromRows(rows);
    const next = friendsSeeLocation ? (current === 'nobody' ? 'friends' : current) : 'nobody';
    const stored = rows.find((row) => row.key === SHARE_ROOM_KEY);
    if (next !== current || !stored) {
      if (!friendsSeeLocation) {
        // Off is what they asked for, whatever was saved meanwhile
        await prisma.userPreference.upsert({
          where: { userId_key: { userId, key: SHARE_ROOM_KEY } },
          create: { userId, key: SHARE_ROOM_KEY, value: next },
          update: { value: next },
        });
      } else if (stored) {
        // On writes only over the choice it read: one saved in Sharing meanwhile is newer and stays
        await prisma.userPreference.updateMany({ where: { userId, key: SHARE_ROOM_KEY, value: { equals: stored.value as Prisma.InputJsonValue } }, data: { value: next } });
      } else {
        await prisma.userPreference.createMany({ data: [{ userId, key: SHARE_ROOM_KEY, value: next }], skipDuplicates: true });
      }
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

/** The most stamps read to find a shared world: the whole passport's cap. */
export const STAMPS_READ = 60;

/** Every world `userId` is a member of or has visited. */
export async function worldsBeenIn(userId: string): Promise<Set<string>> {
  const [memberships, visits] = await Promise.all([
    prisma.worldMember.findMany({ where: { userId }, select: { worldId: true } }),
    prisma.roomAccess.findMany({ where: { userId }, select: { worldId: true }, distinct: ['worldId'] }),
  ]);
  return new Set([...memberships, ...visits].map((row) => row.worldId));
}

/**
 * The world to name beside someone's request: one they show `meId` on their passport and `meId` has been in too.
 * Never a private world, or one they show to nobody.
 */
async function shownSharedWorlds(meId: string, senderIds: string[]): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (senderIds.length === 0) return result;
  const mine = await worldsBeenIn(meId);
  for (const id of senderIds) {
    const stamp = (await visibleStamps(meId, id, STAMPS_READ)).find((one) => mine.has(one.worldId));
    if (stamp) result.set(id, stamp.world);
  }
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
    /** The words that came with the request that made you friends, and whose they were; null without any. */
    hello: { text: string; fromMe: boolean } | null;
  }[];
  /** Requests carry the person's Woka layers and never their chat ID, which is built from their email. */
  incoming: {
    uuid: string;
    name: string | null;
    characterTextures: WokaLayers;
    sharedWorld: string | null;
    /** The room of your latest bubble with them and when, or null when you haven't shared one. */
    met: { room: string; at: string } | null;
    requestedAt: string;
    /** What they wrote with the request, in their own words; null without any. */
    reason: string | null;
  }[];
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
    select: { user1Id: true, user2Id: true, status: true, requestedById: true, createdAt: true, acceptedAt: true, reason: true },
  });
  const [held, blocks] = await Promise.all([
    prisma.heldFriendRequest.findMany({ where: { fromId: me.id }, select: { toId: true, createdAt: true } }),
    prisma.playerBlock.findMany({ where: { blockerId: me.id }, select: { blockedId: true, kind: true } }),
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
  const incomingIds = incomingRows.map((row) => otherId(me.id, row));
  const shared = await shownSharedWorlds(me.id, incomingIds);
  // An extra line on a request: without it, the list still loads.
  const met = await metRooms(me.id, incomingIds).catch((error) => {
    console.error('[Friends] Where requesters were met could not be read:', error);
    return new Map<string, { room: string; at: string }>();
  });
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
        hello: row.reason ? { text: row.reason, fromMe: row.requestedById === me.id } : null,
      });
    } else if (relationship === 'request_received' && row.status === 'pending' && !requestsBlocked.has(id)) {
      list.incoming.push({
        uuid: user.uuid,
        name: user.name,
        characterTextures: wokas.get(id) ?? [],
        sharedWorld: shared.get(id) ?? null,
        met: met.get(id) ?? null,
        requestedAt: row.createdAt.toISOString(),
        reason: row.reason ?? null,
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

/** For each of `otherIds` that `meId` has met in a room that still exists: its name and when. */
async function metRooms(meId: string, otherIds: string[]): Promise<Map<string, { room: string; at: string }>> {
  const met = await metWith(meId, otherIds);
  const places = await placeNames([...met.values()].slice(0, MAX_PLACES).map((entry) => entry.playUri));
  const result = new Map<string, { room: string; at: string }>();
  for (const [id, entry] of met) {
    const room = places[entry.playUri]?.room;
    if (room) result.set(id, { room, at: entry.metAt.toISOString() });
  }
  return result;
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
  /** House rules there: rings are off (a quiet room). */
  quiet?: true;
  /** House rules there: someone inside shows as in the world, never the room. */
  hideRoomName?: true;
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
    select: {
      slug: true,
      name: true,
      houseRules: true,
      world: { select: { slug: true, name: true, houseRules: true, universe: { select: { slug: true, name: true, houseRules: true } } } },
    },
  });
  for (const [playUri, wanted] of slugs) {
    const found = rooms.find((room) =>
      room.slug === wanted.room && room.world.slug === wanted.world && room.world.universe.slug === wanted.universe);
    if (!found) continue;
    const rules = strictest(...[found.world.universe, found.world, found].map((place) => parseHouseRules(place.houseRules)));
    result[playUri] = {
      universe: found.world.universe.name,
      world: found.world.name,
      room: found.name,
      ...(rules.rings === 'off' ? { quiet: true as const } : {}),
      ...(rules.hideRoomName ? { hideRoomName: true as const } : {}),
    };
  }
  return result;
}

/**
 * The rooms each of these players has a tab in right now, as the game says: what decides which house rules hold for
 * them. Nobody is listed when the game can't say (or for someone who is offline): they are inside no place then.
 */
async function roomsOfPeople(uuids: string[]): Promise<Map<string, string[]>> {
  const snapshot = await fetchPresenceSnapshot();
  const wanted = new Set(uuids);
  return new Map(
    (snapshot?.users ?? [])
      .filter((user) => wanted.has(user.uuid))
      .map((user) => [user.uuid, user.sessions.map((session) => session.playUri)]),
  );
}

/**
 * Of these players, the ones the house rules where they are now keep a request from `meId` away from: only members of
 * the place may send one, or nobody.
 */
export async function keptOutByHouseRules(meId: string, uuids: string[]): Promise<Set<string>> {
  const rooms = await roomsOfPeople(uuids);
  const kept = new Set<string>();
  for (const [uuid, playUris] of rooms) {
    if ((await reach('friendRequests', meId, playUris)) !== 'ok') kept.add(uuid);
  }
  return kept;
}

/** Applies `action` from `me` towards `target` and returns how the pair looks afterwards. `choice`: see chooseEveryday. */
export async function applyFriendAction(
  me: Account,
  target: Account,
  action: FriendAction,
  reason: string | null = null,
  choice: EverydayChoice = {},
): Promise<Relationship> {
  if (me.id === target.id) throw new FriendsError('cannot_friend_yourself', 400);
  // Read before the pair is held: it asks the game who is where, and no transaction waits on that
  const keptOut = action === 'request' && (await keptOutByHouseRules(me.id, [target.uuid])).has(target.uuid);
  const blocking = action === 'block' || action === 'block_requests';
  // Sent only once the change is kept
  const notices: (() => void)[] = [];
  // One change at a time for a pair: what one reads, a cancel, an accept or a Block of the other side cannot change under it
  const change = () =>
    prisma.$transaction(async (db) => {
      notices.length = 0;
      const { user1Id, user2Id } = orderedPair(me.id, target.id);
      await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`friends:${user1Id}:${user2Id}`}, 0))`;
      // A Block also ends "you've met": it takes turns with a bubble being recorded, and holds both accounts before it
      // touches a row, so it never deadlocks with an account deletion
      if (blocking) {
        await lockPair(db, me.id, target.id);
        if ((await lockAccounts(db, [me.id, target.id])).size < 2) throw new FriendsError('player_not_found', 404);
      }
      return runAction(db, me, target, action, reason, keptOut, notices, choice);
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
  return db.heldFriendRequest.findUnique({
    where: { fromId_toId: { fromId, toId } },
    select: { createdAt: true, reason: true, ignored: true },
  });
}

/** Keeps `fromId`'s waiting request on their own screen, as they sent it, where `toId` no longer sees it. */
async function hold(db: Db, fromId: string, toId: string): Promise<void> {
  const row = await db.friendship.findUnique({
    where: { user1Id_user2Id: orderedPair(fromId, toId) },
    select: { status: true, requestedById: true, createdAt: true, reason: true },
  });
  if (!row || row.requestedById !== fromId || !OPEN_REQUEST.includes(row.status as FriendshipStatus)) return;
  await db.heldFriendRequest.upsert({
    where: { fromId_toId: { fromId, toId } },
    create: { fromId, toId, createdAt: row.createdAt, reason: row.reason, ignored: row.status === 'ignored' },
    update: {},
  });
}

/** `requests`: the everyday Block. `person`: a People list Block of someone who blocked you first (the pair's row is theirs). */
type BlockKind = 'requests' | 'person';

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

/** A choice of the everyday Block: where it came from, and when it was made. */
export type EverydayChoice = ChoiceFrom & { chosenAt?: Date };

/** The turn that storing an everyday choice takes, and reading a list waits for. */
const blocksOf = (me: Account) => `everyday-blocks:${me.id}`;

/** The browsers a pair's row remembers the counts of, so it cannot grow without end. */
const BROWSERS_KEPT = 100;

/**
 * The counts the pair's rows hold, with this choice's. Where there are too many browsers, this choice's and those a row names
 * as its own stay, however low their counts: without its count, an older choice of that browser would pass for a new one.
 */
function countsWith(rows: { device: string | null; counts: unknown }[], { device, seq }: ChoiceFrom): Record<string, number> {
  const all = new Map<string, number>();
  const add = (name: string, count: unknown) => typeof count === 'number' && all.set(name, Math.max(count, all.get(name) ?? 0));
  for (const row of rows) for (const [name, count] of Object.entries((row.counts ?? {}) as Record<string, unknown>)) add(name, count);
  if (device !== undefined) add(device, seq);
  const named = new Set([device, ...rows.map((row) => row.device)]);
  return Object.fromEntries([...all].sort(([a, one], [b, two]) => Number(named.has(b)) - Number(named.has(a)) || two - one).slice(0, BROWSERS_KEPT));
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
  const at = chosenAt ?? new Date();
  const everyday = { ...pair, kind: 'requests' };
  const fields = { createdAt: true, device: true, counts: true, writtenAt: true } as const;
  const [stored] = await db.playerBlock.findMany({ where: everyday, select: fields });
  // Kept apart from the Blocks, so that whatever reads those, an older Orbit too, never takes a lift for one
  const [lifted] = await db.playerBlockLift.findMany({ where: pair, select: fields });
  const { device, seq, seen } = from;
  const rows = [stored, lifted].filter((row) => row !== undefined);
  const heard = countsWith(rows, { device });
  const [same, opposite] = block ? [stored, lifted] : [lifted, stored];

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
  if (block) {
    await db.playerBlock.upsert({ where: { blockerId_blockedId_kind: { ...pair, kind: 'requests' } }, create: { ...everyday, ...row }, update: row });
    if (lifted) await db.playerBlockLift.deleteMany({ where: pair });
  } else {
    await db.playerBlockLift.upsert({ where: { blockerId_blockedId: pair }, create: { ...pair, ...row }, update: row });
    if (stored) await db.playerBlock.deleteMany({ where: everyday });
  }
  // By when it was noted here: the time it is ordered by can be that of a list read long before
  await db.playerBlockLift.deleteMany({ where: { blockerId: me.id, writtenAt: { lt: new Date(Date.now() - LIFT_NOTED_MS) } } });
}

async function keepBlock(db: Db, me: Account, target: Account, kind: BlockKind): Promise<void> {
  const key = { blockerId: me.id, blockedId: target.id, kind };
  await db.playerBlock.upsert({ where: { blockerId_blockedId_kind: key }, create: key, update: {} });
}

async function hasBlock(blockerId: string, blockedId: string, kind?: BlockKind, db: Db = prisma): Promise<boolean> {
  return !!(await db.playerBlock.findFirst({ where: { blockerId, blockedId, ...(kind ? { kind } : {}) }, select: { kind: true } }));
}

/** Why their choice of who may send requests, or the house rules where they are, refuse `me`; null when yours is taken. */
async function requestRefusal(
  db: Db,
  me: Account,
  target: Account,
  keptOut: boolean,
): Promise<'not_accepting_requests' | 'no_shared_world' | null> {
  const settings = (await loadPeopleSettingsFor([target.id], db)).get(target.id)!;
  if (settings.friendRequestsFrom === 'nobody') return 'not_accepting_requests';
  // "People I've met or share a world with"
  if (
    settings.friendRequestsFrom === 'shared_world' &&
    !(await sharedWorldNames(me.id, [target.id], db)).has(target.id) &&
    !(await metWith(me.id, [target.id], db)).has(target.id)
  ) {
    return 'no_shared_world';
  }
  return keptOut ? 'not_accepting_requests' : null;
}

/** Makes friends on a request of theirs that was held, with their words as the first ones. */
async function befriendHeld(
  db: Db,
  me: Account,
  target: Account,
  reason: string | null,
  notices: (() => void)[],
): Promise<Relationship> {
  await db.friendship.create({
    data: { ...orderedPair(me.id, target.id), status: 'accepted', requestedById: target.id, acceptedAt: new Date(), reason },
  });
  // Yours too, where you had both asked while blocked
  await db.heldFriendRequest.deleteMany({ where: { OR: [{ fromId: target.id, toId: me.id }, { fromId: me.id, toId: target.id }] } });
  notices.push(() => notifyFriendAccepted(target, me));
  return 'friends';
}

async function runAction(
  db: Db,
  me: Account,
  target: Account,
  action: FriendAction,
  reason: string | null,
  /** The house rules where the target is now keep a request from `me` away. */
  keptOut: boolean,
  notices: (() => void)[],
  choice: EverydayChoice,
): Promise<Relationship> {
  const pair = orderedPair(me.id, target.id);
  const row = await findPair(me.id, target.id, db);
  const current = (await hasBlock(me.id, target.id, 'person', db)) ? 'blocked_by_me' : relationshipFor(me.id, row);

  switch (action) {
    case 'request': {
      // Words travel only on a new request (or one of yours still waiting): anything else would drop them
      if (current === 'friends') {
        if (reason) throw new FriendsError('already_friends', 409);
        return current;
      }
      if (current === 'blocked_by_me') throw new FriendsError('blocked', 403);
      if (current === 'request_sent') {
        if (reason) await addReason(db, me, target, reason);
        return current;
      }
      if (current === 'request_received') {
        if (reason) throw new FriendsError('they_asked_first', 409);
        return accept(db, me, target, notices);
      }

      const blocked =
        current === 'blocked_by_them' || (await hasBlock(target.id, me.id, undefined, db));
      // Theirs is held because you blocked them when they sent it
      const waiting = blocked ? null : await heldRequest(target.id, me.id, db);
      if (waiting) {
        // You ask now, so you are friends. Never with words of your own: as for any request of theirs that is waiting,
        // a send says yes to no one
        if (!reason) return befriendHeld(db, me, target, waiting.reason, notices);
        const mine = await hasBlock(me.id, target.id, undefined, db);
        throw mine ? new FriendsError('blocked', 403) : new FriendsError('they_asked_first', 409);
      }
      // Your own held request answers as a waiting one does, words and all
      const held = await heldRequest(me.id, target.id, db);
      if (held) {
        if (blocked && reason && held.reason && held.reason !== reason) throw new FriendsError('already_asked', 409);
        // Still blocked, the first words stand, as on a waiting request. Once lifted, the words you send now are the ones that go
        const words = blocked ? held.reason ?? reason : reason ?? held.reason;
        // Their Block is lifted: asking again is what sends it, where they still take requests from you
        if (!blocked && !(await requestRefusal(db, me, target, keptOut))) {
          await db.heldFriendRequest.deleteMany({ where: { fromId: me.id, toId: target.id } });
          // With the date you first asked, and quietly where they had said "Not now": it is the same request
          await db.friendship.create({
            data: {
              ...pair,
              status: held.ignored ? 'ignored' : 'pending',
              requestedById: me.id,
              reason: words,
              createdAt: held.createdAt,
            },
          });
          if (!held.ignored) notices.push(() => notifyFriendRequest(target, me));
        } else if (words !== held.reason) {
          await db.heldFriendRequest.updateMany({ where: { fromId: me.id, toId: target.id }, data: { reason: words } });
        }
        return 'request_sent';
      }

      // A blocked sender meets the same rules as anyone, so no answer gives the block away
      const refusal = await requestRefusal(db, me, target, keptOut);
      if (refusal) throw new FriendsError(refusal, 403);
      const [open, heldOpen] = await Promise.all([
        db.friendship.count({ where: { requestedById: me.id, status: { in: OPEN_REQUEST } } }),
        db.heldFriendRequest.count({ where: { fromId: me.id } }),
      ]);
      if (open + heldOpen >= MAX_OPEN_REQUESTS) throw new FriendsError('too_many_open_requests', 429);

      if (blocked) {
        await db.heldFriendRequest.create({ data: { fromId: me.id, toId: target.id, reason } });
        return 'request_sent';
      }
      await db.friendship.create({ data: { ...pair, status: 'pending', requestedById: me.id, reason } });
      notices.push(() => notifyFriendRequest(target, me));
      return 'request_sent';
    }
    case 'accept':
      if (current === 'friends') return current;
      if (current !== 'request_received') {
        // Theirs may be held, from when you blocked them: with that Block lifted, your "Say yes" is for it
        const unblocked =
          current === 'none' &&
          !(await hasBlock(me.id, target.id, undefined, db)) &&
          !(await hasBlock(target.id, me.id, undefined, db));
        const waiting = unblocked ? await heldRequest(target.id, me.id, db) : null;
        if (!waiting) throw new FriendsError('no_request', 409);
        return befriendHeld(db, me, target, waiting.reason, notices);
      }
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
      // A Block of any kind ends "you've met", in the same change: both happen or neither does
      await forgetMet(me.id, target.id, db);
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
          data: { status: 'blocked', requestedById: me.id, acceptedAt: null, reason: null },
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
      await chooseEveryday(db, me, target, true, choice.chosenAt, choice);
      await forgetMet(me.id, target.id, db);
      // Waiting requests end: theirs stays on their screen only, yours is taken back
      await hold(db, target.id, me.id);
      await db.friendship.deleteMany({ where: { ...pair, status: { in: OPEN_REQUEST } } });
      await db.heldFriendRequest.deleteMany({ where: { fromId: me.id, toId: target.id } });
      return current === 'friends' || current === 'blocked_by_me' ? current : 'none';
    case 'unblock_requests':
      await chooseEveryday(db, me, target, false, choice.chosenAt, choice);
      return current;
  }
}

/**
 * Puts words on a request that is already waiting without any. One request carries one set of words: other words are
 * refused, so nobody is told theirs were sent when they were not. A "Not now" row takes them too, which tells nothing.
 */
async function addReason(db: Db, me: Account, target: Account, reason: string): Promise<void> {
  const pair = orderedPair(me.id, target.id);
  const { count } = await db.friendship.updateMany({
    where: { ...pair, status: { in: OPEN_REQUEST }, requestedById: me.id, reason: null },
    data: { reason },
  });
  if (count > 0) return;
  const row = await db.friendship.findUnique({ where: { user1Id_user2Id: pair }, select: { reason: true, status: true } });
  if (row?.reason !== reason) {
    // They may have said yes a moment ago: that is why the words did not go
    throw new FriendsError(row?.status === 'accepted' ? 'already_friends' : 'already_asked', 409);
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

/**
 * Who has a request waiting for `me` to say yes to, "Not now" and held ones included. They asked you, so you may
 * find them whatever their Find me by name says. Never anyone blocked, either way.
 */
export async function requestersOf(me: Account): Promise<{ uuid: string; name: string | null; characterTextures: WokaLayers }[]> {
  const [rows, held, blocks] = await Promise.all([
    prisma.friendship.findMany({
      where: { status: { in: [...OPEN_REQUEST, 'blocked'] }, OR: [{ user1Id: me.id }, { user2Id: me.id }] },
      select: { user1Id: true, user2Id: true, status: true, requestedById: true },
    }),
    prisma.heldFriendRequest.findMany({ where: { toId: me.id }, select: { fromId: true } }),
    prisma.playerBlock.findMany({ where: { OR: [{ blockerId: me.id }, { blockedId: me.id }] }, select: { blockerId: true, blockedId: true } }),
  ]);
  // A People list Block is the pair's own row; the everyday one is kept beside it
  const blocked = new Set([
    ...blocks.flatMap((one) => [one.blockerId, one.blockedId]),
    ...rows.filter((row) => row.status === 'blocked').map((row) => otherId(me.id, row)),
  ]);
  const ids = [...new Set([
    ...rows.filter((row) => row.requestedById !== me.id).map((row) => otherId(me.id, row)),
    ...held.map((one) => one.fromId),
  ])].filter((id) => !blocked.has(id));
  if (ids.length === 0) return [];
  const users = await prisma.user.findMany({ where: { id: { in: ids }, isGuest: false }, select: { id: true, uuid: true, name: true } });
  const wokas = await wokaTexturesForMany(users.map((user) => user.id)).catch(() => new Map<string, WokaLayers>());
  return users.map((user) => ({ uuid: user.uuid, name: user.name, characterTextures: wokas.get(user.id) ?? [] }));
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
export async function searchPeople(
  me: Account,
  rawQuery: string,
  /** Narrows to one account, to that exact name, or to names starting with it, under the same rules. */
  only: { uuid?: string; exactName?: boolean; namePrefix?: boolean } = {},
): Promise<SearchResult[]> {
  const query = rawQuery.trim();
  // A picked account is found by its id: the name on the card may since have changed, or be written differently
  if (!only.uuid && (query.length < SEARCH_MIN_LENGTH || query.length > SEARCH_MAX_LENGTH)) {
    throw new FriendsError('query_length', 400);
  }
  const users = await prisma.user.findMany({
    where: {
      isGuest: false,
      id: { not: me.id },
      ...(only.uuid
        ? { uuid: only.uuid }
        : {
            name: {
              [only.exactName ? 'equals' : only.namePrefix ? 'startsWith' : 'contains']: query,
              mode: 'insensitive' as const,
            },
          }),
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

  // A place can turn "Find me by name" off for everyone inside it.
  const rooms = await roomsOfPeople(users.map((user) => user.uuid));
  const places = await placesAt([...rooms.values()].flat());
  const unfindable = (uuid: string) =>
    (rooms.get(uuid) ?? []).some((playUri) => {
      const place = places.get(playUri);
      return !!place && effectiveRules(place).findByName === 'off';
    });

  const results: SearchResult[] = [];
  for (const user of users) {
    const standing = relationshipFor(me.id, rowFor.get(user.id));
    if (standing === 'blocked_by_me' || standing === 'blocked_by_them' || blocked.has(user.id) || unfindable(user.uuid)) continue;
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
