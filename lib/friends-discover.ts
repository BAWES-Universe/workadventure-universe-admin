import { randomInt } from 'crypto';
import { Prisma } from '@prisma/client';
import { prisma } from './db';
import {
  FriendsError,
  MAX_PLACES,
  findAccount,
  placeNames,
  relationshipBetween,
  relationshipFor,
  shownRelationship,
  type Account,
  type Relationship,
  type WokaLayers,
} from './friends';
import { hiddenFromMet, metCutoff, saveMet } from './people-met';
import { wokaTexturesForMany } from './woka-avatar';

/** Ways to find someone you know: the people you've met, your friend link, and writing to someone who asked you. */

/** The most people one bubble reports at once. */
export const MAX_MET_AT_ONCE = 50;
/** The most people listed under "People you've met". */
export const MET_LIST_LIMIT = 50;

/** The room link without its query and hash: nothing but the room is kept. */
function roomLink(playUri: string): string | null {
  try {
    const url = new URL(playUri);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return playUri.length <= 2000 ? `${url.origin}${url.pathname}` : null;
  } catch {
    return null;
  }
}

/**
 * `userUuid` joined a bubble with `otherUuids` in the room `playUri`. Kept for signed-in players only. Returns how
 * many pairs were kept.
 */
export async function recordMet(userUuid: string, otherUuids: string[], playUri: string): Promise<number> {
  const link = roomLink(playUri);
  if (!link) throw new FriendsError('invalid_play_uri', 400);
  const me = await findAccount(userUuid);
  if (!me || otherUuids.length === 0) return 0;
  const others = await prisma.user.findMany({
    where: { uuid: { in: otherUuids }, isGuest: false, id: { not: me.id } },
    select: { id: true },
  });
  return saveMet(me.id, others.map((user) => user.id), link);
}

export interface MetPerson {
  uuid: string;
  name: string | null;
  characterTextures: WokaLayers;
  /** The room of the latest bubble; empty when the room is gone. */
  room: string;
  metAt: string;
  relationship: Relationship;
}

// How many meetings are read at a time while filling the list.
const MET_PAGE = 200;

/** The people `me` has met and isn't friends with yet, newest first. Only `me` ever gets this list. */
export async function listMet(me: Account): Promise<MetPerson[]> {
  const friendships = await prisma.friendship.findMany({
    where: { OR: [{ user1Id: me.id }, { user2Id: me.id }] },
    select: { user1Id: true, user2Id: true, status: true, requestedById: true },
  });
  const rowFor = new Map(friendships.map((row) => [row.user1Id === me.id ? row.user2Id : row.user1Id, row]));
  const hidden = await hiddenFromMet(me.id);
  const held = await prisma.heldFriendRequest.findMany({ where: { fromId: me.id }, select: { toId: true } });
  const heldFor = new Set(held.map((one) => one.toId));
  // A held request reads as sent, as it does everywhere else
  const shownFor = (otherId: string): Relationship => {
    const standing = relationshipFor(me.id, rowFor.get(otherId));
    return standing !== 'friends' && heldFor.has(otherId) ? 'request_sent' : standing;
  };
  const since = metCutoff();
  const listed: { otherId: string; playUri: string; metAt: Date }[] = [];
  const byId = new Map<string, { id: string; uuid: string; name: string | null }>();
  // Page by page, so friends and hidden people met more recently never crowd out the people to list.
  for (let skip = 0; listed.length < MET_LIST_LIMIT; skip += MET_PAGE) {
    const rows = await prisma.personMet.findMany({
      where: { metAt: { gte: since }, OR: [{ user1Id: me.id }, { user2Id: me.id }] },
      select: { user1Id: true, user2Id: true, playUri: true, metAt: true },
      orderBy: [{ metAt: 'desc' }, { user1Id: 'asc' }, { user2Id: 'asc' }],
      skip,
      take: MET_PAGE,
    });
    const met = rows
      .map((row) => ({ ...row, otherId: row.user1Id === me.id ? row.user2Id : row.user1Id }))
      .filter((row) => {
        const relationship = shownFor(row.otherId);
        // A meeting recorded between two pages moves the rest down, so one can be read twice.
        return !byId.has(row.otherId) && !hidden.has(row.otherId) && (relationship === 'none' || relationship === 'request_sent' || relationship === 'request_received');
      });
    if (met.length > 0) {
      const users = await prisma.user.findMany({
        where: { id: { in: met.map((row) => row.otherId) }, isGuest: false },
        select: { id: true, uuid: true, name: true },
      });
      for (const user of users) byId.set(user.id, user);
      listed.push(...met.filter((row) => byId.has(row.otherId)).slice(0, MET_LIST_LIMIT - listed.length));
    }
    if (rows.length < MET_PAGE) break;
  }
  if (listed.length === 0) return [];
  const places = await placeNames([...new Set(listed.map((row) => row.playUri))].slice(0, MAX_PLACES));
  // Never fails the list: someone without a Woka here is drawn with the game's default one.
  const wokas = await wokaTexturesForMany(listed.map((row) => row.otherId)).catch(() => new Map<string, WokaLayers>());
  return listed.map((row) => {
    const user = byId.get(row.otherId)!;
    return {
      uuid: user.uuid,
      name: user.name,
      characterTextures: wokas.get(user.id) ?? [],
      room: places[row.playUri]?.room ?? '',
      metAt: row.metAt.toISOString(),
      relationship: shownFor(row.otherId),
    };
  });
}

// No look-alikes (0/o, 1/l/i): a link may be read out or typed.
const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const CODE_RANDOM_LENGTH = 8;
export const FRIEND_CODE_PATTERN = /^[a-z0-9-]{4,64}$/;

/** "khalid-x7k3m9qa": their name (latin letters and digits, when it has any) and a random tail nobody can guess. */
export function newFriendCode(name: string | null): string {
  const slug = (name ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 24)
    .replace(/^-+|-+$/g, '');
  let random = '';
  for (let i = 0; i < CODE_RANDOM_LENGTH; i++) random += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return slug ? `${slug}-${random}` : random;
}

/** `me`'s own friend link code, made the first time it is asked for. The link never holds their id or email. */
export async function friendLinkCode(me: Account): Promise<string> {
  const existing = await prisma.friendLink.findUnique({ where: { userId: me.id }, select: { code: true } });
  if (existing) return existing.code;
  try {
    const made = await prisma.friendLink.create({ data: { userId: me.id, code: newFriendCode(me.name) }, select: { code: true } });
    return made.code;
  } catch (error) {
    // Two tabs asked at once: the first one's code stays.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const made = await prisma.friendLink.findUnique({ where: { userId: me.id }, select: { code: true } });
      if (made) return made.code;
    }
    throw error;
  }
}

export interface FriendLinkCard {
  found: boolean;
  uuid: string;
  name: string | null;
  characterTextures: WokaLayers;
  visitCardUrl: string;
  relationship: Relationship | 'self';
}

const NOT_FOUND: FriendLinkCard = { found: false, uuid: '', name: null, characterTextures: [], visitCardUrl: '', relationship: 'none' };

/**
 * The card behind a friend link: what their player card in the game shows, never their email or chat ID. It reads as
 * no such link to a viewer who has the owner under their own People list Block. A Block by the owner changes nothing
 * here: the blocked person is never told, and a request of theirs that is held reads as sent. `viewerUuid` is empty
 * for a guest.
 */
export async function openFriendLink(code: string, viewerUuid: string | null): Promise<FriendLinkCard> {
  if (!FRIEND_CODE_PATTERN.test(code)) return NOT_FOUND;
  const link = await prisma.friendLink.findUnique({ where: { code }, select: { userId: true } });
  if (!link) return NOT_FOUND;
  const owner = await prisma.user.findUnique({
    where: { id: link.userId },
    select: { id: true, uuid: true, name: true, matrixChatId: true, isGuest: true },
  });
  if (!owner || owner.isGuest) return NOT_FOUND;
  const viewer = viewerUuid ? await findAccount(viewerUuid) : null;
  let relationship: FriendLinkCard['relationship'] = 'none';
  if (viewer && viewer.id === owner.id) relationship = 'self';
  else if (viewer) {
    relationship = await shownRelationship(viewer, owner);
    if (relationship === 'blocked_by_me') return NOT_FOUND;
  }
  const visitCard = await prisma.visitCard.findUnique({ where: { userId: owner.id }, select: { userId: true } });
  const baseUrl = process.env.NEXT_PUBLIC_API_URL || process.env.NEXT_PUBLIC_BASE_URL || process.env.BASE_URL || '';
  const wokas = await wokaTexturesForMany([owner.id]).catch(() => new Map<string, WokaLayers>());
  return {
    found: true,
    uuid: owner.uuid,
    name: owner.name,
    characterTextures: wokas.get(owner.id) ?? [],
    visitCardUrl: visitCard && baseUrl ? `${baseUrl}/api/profile/${encodeURIComponent(owner.uuid)}?embed=true` : '',
    relationship,
  };
}

/**
 * "Message first": the chat ID of someone whose friend request is waiting for `me`. It is built from their email, so
 * requests never carry it; it is handed out only here, to the one person they asked, when that person chooses to
 * write to them.
 */
export async function messageFirstChatId(me: Account, requester: Account): Promise<string> {
  // A request from someone under your Block is not listed, also where an older Orbit put it in the pair's row
  const blocked = await prisma.playerBlock.findFirst({ where: { blockerId: me.id, blockedId: requester.id }, select: { kind: true } });
  if (blocked || (await relationshipBetween(me, requester)) !== 'request_received') throw new FriendsError('no_request', 409);
  if (!requester.matrixChatId) throw new FriendsError('no_chat', 409);
  return requester.matrixChatId;
}
