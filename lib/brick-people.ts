import { prisma } from '@/lib/db';
import {
  SEARCH_MAX_LENGTH,
  SEARCH_MIN_LENGTH,
  FriendsError,
  keptOutByHouseRules,
  listFriends,
  loadPeopleSettingsFor,
  orderedPair,
  requestersOf,
  searchPeople,
  sharedWorldNames,
  STAMPS_READ,
  worldsBeenIn,
  type Account,
  type Relationship,
  type WokaLayers,
} from '@/lib/friends';
import { visibleStamps } from '@/lib/passport';
import { metWith } from '@/lib/people-met';

/**
 * What a Brick may tell the person it is talking to about someone ("Who is Lina?").
 *
 * The one rule: a Brick only repeats what that person shows on their own profile to the one asking. So who can be found
 * comes from what the person already has (their own friends, people who asked them, and Find me by name, which leaves
 * out blocks in both directions), and nothing is read about anyone else. Private places, friends and chat addresses are never read.
 * Someone private, blocked or missing is the same empty answer.
 */
export interface FoundPerson {
  uuid: string;
  name: string;
  /** Their Woka layers, bottom first; empty when they have none to show. */
  look: WokaLayers;
  /** A public world on their passport (only when they show it to the asker) that the asker has been in too. */
  sharedWorld: string | null;
  bio: string | null;
  links: { label: string; url: string }[];
  /** Public worlds on their passport, only when they show it to the asker. */
  places: string[];
  relationship: Exclude<Relationship, 'blocked_by_me' | 'blocked_by_them'>;
  /** Whether a friend request from the asker would be taken. Only ever true when they are strangers to each other. */
  canAsk: boolean;
  /** The asker's request is already waiting with words on it, so no other words can be sent. */
  noteSent: boolean;
}

export const MAX_PEOPLE = 5;
const MAX_PLACES_SHOWN = 3;
const MAX_LINKS = 5;

type Match = { uuid: string; name: string; look: WokaLayers; relationship: FoundPerson['relationship'] };

/** Exact name first, then names that start with the words asked for, then the rest. */
function rank(name: string, query: string): number {
  const n = name.toLocaleLowerCase();
  const q = query.toLocaleLowerCase();
  return n === q ? 0 : n.startsWith(q) ? 1 : 2;
}

async function matches(me: Account, query: string, uuid?: string): Promise<Match[]> {
  const wanted = query.toLocaleLowerCase();
  // The exact name and names that start with it are asked for on their own: a common part of a name can fill the
  // search, which is alphabetical, before they are reached
  const [friends, asked, found] = await Promise.all([
    listFriends(me),
    requestersOf(me),
    uuid
      ? searchPeople(me, query, { uuid })
      : Promise.all([
          searchPeople(me, query, { exactName: true }),
          searchPeople(me, query, { namePrefix: true }),
          searchPeople(me, query),
        ]).then((lists) => lists.flat()),
  ]);
  const all = new Map<string, Match>();
  const isWanted = (person: { uuid: string; name: string | null }) =>
    uuid ? person.uuid === uuid : (person.name ?? '').toLocaleLowerCase().includes(wanted);
  // Your own friends, and whoever asked you, are found even with Find me by name off.
  for (const friend of friends.friends.filter(isWanted)) {
    all.set(friend.uuid, { uuid: friend.uuid, name: friend.name ?? '', look: friend.characterTextures, relationship: 'friends' });
  }
  for (const person of asked.filter(isWanted)) {
    if (all.has(person.uuid)) continue;
    all.set(person.uuid, { uuid: person.uuid, name: person.name ?? '', look: person.characterTextures, relationship: 'request_received' });
  }
  for (const person of found) {
    if (all.has(person.uuid)) continue;
    if (person.relationship === 'blocked_by_me' || person.relationship === 'blocked_by_them') continue;
    all.set(person.uuid, { uuid: person.uuid, name: person.name ?? '', look: person.characterTextures, relationship: person.relationship });
  }
  return [...all.values()].sort((a, b) => rank(a.name, query) - rank(b.name, query) || a.name.localeCompare(b.name));
}

export async function lookUpPeople(
  me: Account,
  rawQuery: string,
  /** The one person already picked ("Ask to meet" under their profile), found under the same rules. */
  uuid?: string,
): Promise<{ people: FoundPerson[]; more: boolean }> {
  const query = rawQuery.trim();
  if (!uuid && (query.length < SEARCH_MIN_LENGTH || query.length > SEARCH_MAX_LENGTH)) throw new FriendsError('query_length', 400);
  const all = await matches(me, query, uuid);
  const shown = all.slice(0, MAX_PEOPLE);
  if (shown.length === 0) return { people: [], more: false };

  const users = await prisma.user.findMany({
    where: { uuid: { in: shown.map((person) => person.uuid) }, isGuest: false },
    select: { id: true, uuid: true },
  });
  const idOf = new Map(users.map((user) => [user.uuid, user.id]));
  const ids = users.map((user) => user.id);

  const [cards, beenIn, settings, anyShared, noted, heldNoted, theirBlocks] = await Promise.all([
    prisma.visitCard.findMany({ where: { userId: { in: ids } }, select: { userId: true, bio: true, links: true } }),
    worldsBeenIn(me.id),
    loadPeopleSettingsFor(ids),
    sharedWorldNames(me.id, ids),
    prisma.friendship.findMany({
      where: {
        requestedById: me.id,
        status: { in: ['pending', 'ignored'] },
        reason: { not: null },
        OR: ids.map((id) => orderedPair(me.id, id)),
      },
      select: { user1Id: true, user2Id: true },
    }),
    // A request held from someone who blocked the asker reads like any other
    prisma.heldFriendRequest.findMany({ where: { fromId: me.id, toId: { in: ids }, reason: { not: null } }, select: { toId: true } }),
    // The everyday Block only: anyone behind a People list Block is not found at all
    prisma.playerBlock.findMany({ where: { blockerId: { in: ids }, blockedId: me.id, kind: 'requests' }, select: { blockerId: true } }),
  ]);
  // Held words count as waiting only while that Block stands: once lifted they have not gone, so asking again must be on offer
  const blocksMe = new Set(theirBlocks.map((one) => one.blockerId));
  // What a request itself is held to (lib/friends.ts): people they've met, and the house rules where they are now
  const [met, keptOut] = await Promise.all([metWith(me.id, ids), keptOutByHouseRules(me.id, shown.map((person) => person.uuid))]);
  const notedIds = new Set([
    ...noted.flatMap((row) => [row.user1Id, row.user2Id]),
    ...heldNoted.map((row) => row.toId).filter((id) => blocksMe.has(id)),
  ]);

  const people: FoundPerson[] = [];
  for (const person of shown) {
    const id = idOf.get(person.uuid);
    if (!id) continue;
    const card = cards.find((row) => row.userId === id);
    const stamps = await visibleStamps(me.id, id, STAMPS_READ);
    const sharedStamp = stamps.find((stamp) => beenIn.has(stamp.worldId));
    const from = settings.get(id)?.friendRequestsFrom;
    const links = Array.isArray(card?.links) ? (card.links as Array<{ label?: unknown; url?: unknown }>) : [];
    people.push({
      uuid: person.uuid,
      name: person.name,
      look: person.look,
      // Never from membership alone: that would name a private world, or one they show to nobody
      sharedWorld: sharedStamp?.world ?? null,
      bio: card?.bio?.trim() || null,
      // Web links only, as on their profile page.
      links: links
        .flatMap((link) =>
          typeof link?.url === 'string' && /^https?:\/\//i.test(link.url)
            ? [{ label: typeof link.label === 'string' ? link.label : link.url, url: link.url }]
            : [],
        )
        .slice(0, MAX_LINKS),
      places: stamps.slice(0, MAX_PLACES_SHOWN).map((stamp) => stamp.world),
      relationship: person.relationship,
      canAsk:
        person.relationship === 'none' &&
        !keptOut.has(person.uuid) &&
        (from === 'anyone' || (from === 'shared_world' && (anyShared.has(id) || met.has(id)))),
      noteSent: person.relationship === 'request_sent' && notedIds.has(id),
    });
  }
  return { people, more: all.length > MAX_PEOPLE };
}
