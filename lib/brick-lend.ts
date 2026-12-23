import { prisma } from '@/lib/db';
import { whereIsBrick } from '@/lib/brick-visit';
import { standingMeeting } from '@/lib/brick-met';
import { universesOf } from '@/lib/brick-people';
import { checkKeyForOthers } from '@/lib/ai-key-pay';
import { lendModels } from '@/lib/ai-key-model-list';

/** Where a chat with a Brick happens: said in the room the Brick stands in (`nearby`, with that room), or anywhere else. */
export interface SaidWhere {
  roomUrl?: string | null;
  nearby?: boolean;
}

/** Someone who is not the Brick's holder: someone it is shared with (`member`), or anyone else it answers. */
export interface NotHolder {
  /** Null for a guest. */
  id: string | null;
  member: boolean;
}

type BrickPlace = { universeId: string; room: { world: { id: string } } } | null | undefined;

/**
 * Picks the universe of a place for this person: null when the place is unknown or they are banned there, so a universe
 * or world they are banned from never counts for a lend.
 */
async function openTo(personId: string | null): Promise<(place: BrickPlace) => string | null> {
  const bans = personId
    ? await prisma.ban.findMany({ where: { userId: personId, isActive: true, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] }, select: { universeId: true, worldId: true } })
    : [];
  return (place) =>
    place && !bans.some((ban) => (ban.worldId ? ban.worldId === place.room.world.id : ban.universeId === null || ban.universeId === place.universeId)) ? place.universeId : null;
}

/**
 * The universe whose lend can answer a visitor's reply: that of the place they are judged by, unless they are banned
 * there, or they are said to be nearby in a room nobody named.
 */
export async function visitorUniverse(personId: string | null, place: BrickPlace, where: SaidWhere = {}): Promise<string | null> {
  if (where.nearby && !where.roomUrl) return null;
  return (await openTo(personId))(place);
}

/** Whether the key picked to look at images, with its model, is lent to this universe too. */
export async function imageKeyLent(pick: { keyId: string; model: string }, universeId: string): Promise<boolean> {
  const lent = await prisma.aiKeyLend.findUnique({ where: { providerId_universeId: { providerId: pick.keyId, universeId } }, select: { models: true } });
  const models = lendModels(lent?.models);
  return !!lent && (!models || models.includes(pick.model));
}

/**
 * The universes whose lends of the holder's keys can answer someone who is not the holder (Khalid 23 Dec: a lent key
 * covers everyone the Brick there talks to, so whoever lends, manages or uses it has nothing to tick or check; the lender
 * accepts that use).
 * Said nearby in a room: that room's universe and no other, and none when the room is not known, so a chat in a universe
 * the key was not lent to never runs on it. Anywhere else (a direct message, their own task): where the Brick lives or
 * visits, and where they met it. Someone it is shared with also has the "everyone in" they joined through or it is shared
 * with, so they are never served worse than a visitor who met it in the same place. A universe or world they are banned
 * from counts for nothing.
 */
export async function lendUniversesFor(botId: string, person: NotHolder, where: SaidWhere = {}): Promise<string[]> {
  if (where.nearby && !where.roomUrl) return [];
  const open = await openTo(person.id);

  if (where.nearby) {
    const here = open((await whereIsBrick(botId, where.roomUrl!))?.place);
    return here ? [here] : [];
  }
  const standsIn = await whereIsBrick(botId, null);
  const met = person.id && (person.member || !standsIn) ? await standingMeeting(botId, person.id) : null;
  // A visitor is judged as their reply is (lib/bot-ai-credentials.ts): where it is now, else where they met it
  if (!person.member || !person.id) {
    const one = open(standsIn?.place ?? met?.place);
    return one ? [one] : [];
  }
  const [row, teams, theirs] = await Promise.all([
    prisma.brickMember.findUnique({ where: { botId_userId: { botId, userId: person.id } }, select: { universeId: true } }),
    prisma.brickTeam.findMany({ where: { botId }, select: { universeId: true }, orderBy: { createdAt: 'asc' } }),
    universesOf(person.id),
  ]);
  const inTheirs = new Set(theirs.map((universe) => universe.id));
  // No world to ask here: only a ban from that universe, or from everywhere, shuts one they joined through
  const joined = [row?.universeId, ...teams.map((team) => team.universeId).filter((id) => inTheirs.has(id))].map((id) => (id ? open({ universeId: id, room: { world: { id: '' } } }) : null));
  return [...new Set([open(standsIn?.place), joined[0], open(met?.place), ...joined.slice(1)].filter((id): id is string => !!id))];
}

/**
 * The universe whose lend of the Brick's AI key answers this person, or null: then they are on their own allowance.
 * With a key picked to look at images, a universe both are lent to comes first, as long as the Brick answers on the
 * same model there: the pick for images never narrows what their replies run on.
 */
export async function lentUniverseFor(
  bot: { id: string; ownerId: string | null; aiProviderRef: string | null; aiModel?: string | null },
  person: NotHolder,
  where: SaidWhere = {},
  images: { keyId: string; model: string } | null = null,
): Promise<string | null> {
  let first: string | null = null;
  for (const universeId of await lendUniversesFor(bot.id, person, where)) {
    const verdict = await checkKeyForOthers(bot.id, universeId, bot);
    if (!verdict.ok) continue;
    if (!images) return universeId;
    const covers = await imageKeyLent(images, universeId);
    if (first === null) {
      if (covers) return universeId;
      first = universeId;
    } else if (covers && (!verdict.lendModels || (!!bot.aiModel && verdict.lendModels.includes(bot.aiModel)))) return universeId;
  }
  return first;
}
