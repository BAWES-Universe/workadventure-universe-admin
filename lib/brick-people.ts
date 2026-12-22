import { prisma } from '@/lib/db';
import {
  SEARCH_MAX_LENGTH,
  SEARCH_MIN_LENGTH,
  FriendsError,
  listFriends,
  loadPeopleSettingsFor,
  searchPeople,
  sharedWorldNames,
  type Account,
  type Relationship,
  type WokaLayers,
} from '@/lib/friends';
import { visibleStamps } from '@/lib/passport';

/**
 * What a Brick may tell the person it is talking to about someone ("Who is Lina?").
 *
 * The one rule: a Brick only repeats what that person shows on their own profile to the one asking. So who can be found
 * comes from the two lists the person already has (their own friends, and Find me by name, which leaves out blocks in
 * both directions), and nothing is read about anyone else. Private places, friends and chat addresses are never read.
 * Someone private, blocked or missing is the same empty answer.
 */
export interface FoundPerson {
  uuid: string;
  name: string;
  /** Their Woka layers, bottom first; empty when they have none to show. */
  look: WokaLayers;
  /** A world both are members of, or else a public one on their passport that the asker has been in too. */
  sharedWorld: string | null;
  bio: string | null;
  links: { label: string; url: string }[];
  /** Public worlds on their passport, only when they show it to the asker. */
  places: string[];
  relationship: Exclude<Relationship, 'blocked_by_me' | 'blocked_by_them'>;
  /** Whether a friend request from the asker would be taken. Only ever true when they are strangers to each other. */
  canAsk: boolean;
}

export const MAX_PEOPLE = 5;
const MAX_PLACES_SHOWN = 3;
const MAX_LINKS = 5;
/** Stamps read to find a shared world: the whole passport's cap. */
const STAMPS_READ = 60;

type Match = { uuid: string; name: string; look: WokaLayers; relationship: FoundPerson['relationship'] };

/** Exact name first, then names that start with the words asked for, then the rest. */
function rank(name: string, query: string): number {
  const n = name.toLocaleLowerCase();
  const q = query.toLocaleLowerCase();
  return n === q ? 0 : n.startsWith(q) ? 1 : 2;
}

async function matches(me: Account, query: string): Promise<Match[]> {
  const wanted = query.toLocaleLowerCase();
  const [friends, found] = await Promise.all([listFriends(me), searchPeople(me, query)]);
  const all = new Map<string, Match>();
  // Your own friends are found even with Find me by name off.
  for (const friend of friends.friends) {
    if (!(friend.name ?? '').toLocaleLowerCase().includes(wanted)) continue;
    all.set(friend.uuid, { uuid: friend.uuid, name: friend.name ?? '', look: friend.characterTextures, relationship: 'friends' });
  }
  for (const person of found) {
    if (all.has(person.uuid)) continue;
    if (person.relationship === 'blocked_by_me' || person.relationship === 'blocked_by_them') continue;
    all.set(person.uuid, { uuid: person.uuid, name: person.name ?? '', look: person.characterTextures, relationship: person.relationship });
  }
  return [...all.values()].sort((a, b) => rank(a.name, query) - rank(b.name, query) || a.name.localeCompare(b.name));
}

export async function lookUpPeople(me: Account, rawQuery: string): Promise<{ people: FoundPerson[]; more: boolean }> {
  const query = rawQuery.trim();
  if (query.length < SEARCH_MIN_LENGTH || query.length > SEARCH_MAX_LENGTH) throw new FriendsError('query_length', 400);
  const all = await matches(me, query);
  const shown = all.slice(0, MAX_PEOPLE);
  if (shown.length === 0) return { people: [], more: false };

  const users = await prisma.user.findMany({
    where: { uuid: { in: shown.map((person) => person.uuid) }, isGuest: false },
    select: { id: true, uuid: true },
  });
  const idOf = new Map(users.map((user) => [user.uuid, user.id]));
  const ids = users.map((user) => user.id);

  const [cards, memberships, visits, settings, anyShared] = await Promise.all([
    prisma.visitCard.findMany({ where: { userId: { in: ids } }, select: { userId: true, bio: true, links: true } }),
    prisma.worldMember.findMany({
      where: { userId: { in: [me.id, ...ids] } },
      select: { userId: true, worldId: true, world: { select: { name: true } } },
    }),
    prisma.roomAccess.findMany({ where: { userId: me.id }, select: { worldId: true }, distinct: ['worldId'] }),
    loadPeopleSettingsFor(ids),
    sharedWorldNames(me.id, ids),
  ]);
  const myMemberships = new Set(memberships.filter((row) => row.userId === me.id).map((row) => row.worldId));
  const beenIn = new Set([...myMemberships, ...visits.map((visit) => visit.worldId)]);

  const people: FoundPerson[] = [];
  for (const person of shown) {
    const id = idOf.get(person.uuid);
    if (!id) continue;
    const card = cards.find((row) => row.userId === id);
    const stamps = await visibleStamps(me.id, id, STAMPS_READ);
    const fellow = memberships.find((row) => row.userId === id && myMemberships.has(row.worldId));
    const sharedStamp = stamps.find((stamp) => beenIn.has(stamp.worldId));
    const from = settings.get(id)?.friendRequestsFrom;
    const links = Array.isArray(card?.links) ? (card.links as Array<{ label?: unknown; url?: unknown }>) : [];
    people.push({
      uuid: person.uuid,
      name: person.name,
      look: person.look,
      sharedWorld: fellow?.world.name ?? sharedStamp?.world ?? null,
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
        (from === 'anyone' || (from === 'shared_world' && anyShared.has(id))),
    });
  }
  return { people, more: all.length > MAX_PEOPLE };
}
