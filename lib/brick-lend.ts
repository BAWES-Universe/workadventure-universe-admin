import { prisma } from '@/lib/db';
import { whereIsBrick } from '@/lib/brick-visit';
import { standingMeeting } from '@/lib/brick-met';
import { universesOf } from '@/lib/brick-people';
import { checkKeyForOthers } from '@/lib/ai-key-pay';

/** Where a chat with a shared Brick happens: said in the room the Brick stands in (`nearby`, with that room), or anywhere else. */
export interface SaidWhere {
  roomUrl?: string | null;
  nearby?: boolean;
}

/**
 * The universes whose lends can answer someone a Brick is shared with (Khalid 23 Dec: a lent key covers everyone the Brick
 * there talks to, so whoever lends, manages or uses it has nothing to tick or check; the lender accepts that use).
 * Said nearby in a room: that room's universe and no other, so a chat in a universe the key was not lent to never runs on it.
 * Anywhere else (a direct message, their own task): every universe the Brick is set up in for them. That is where it lives
 * or visits, the "everyone in" they joined through or it is shared with, and where they met it, so someone it is shared with
 * is never served worse than a visitor who met it in the same place.
 */
export async function lendUniversesFor(botId: string, memberId: string, where: SaidWhere = {}): Promise<string[]> {
  if (where.nearby) {
    const here = await whereIsBrick(botId, where.roomUrl ?? null);
    return here ? [here.universeId] : [];
  }
  const [standsIn, row, met, teams, theirs] = await Promise.all([
    whereIsBrick(botId, null),
    prisma.brickMember.findUnique({ where: { botId_userId: { botId, userId: memberId } }, select: { universeId: true } }),
    standingMeeting(botId, memberId),
    prisma.brickTeam.findMany({ where: { botId }, select: { universeId: true }, orderBy: { createdAt: 'asc' } }),
    universesOf(memberId),
  ]);
  const inTheirs = new Set(theirs.map((universe) => universe.id));
  const found = [standsIn?.universeId, row?.universeId, met?.place?.universeId, ...teams.map((team) => team.universeId).filter((id) => inTheirs.has(id))];
  return [...new Set(found.filter((id): id is string => !!id))];
}

/** The universe whose lend of the Brick's AI key answers someone it is shared with, or null: then they are on their own allowance. */
export async function lentUniverseFor(
  bot: { id: string; ownerId: string | null; aiProviderRef: string | null },
  memberId: string,
  where: SaidWhere = {},
): Promise<string | null> {
  for (const universeId of await lendUniversesFor(bot.id, memberId, where)) {
    if ((await checkKeyForOthers(bot.id, universeId, bot)).ok) return universeId;
  }
  return null;
}
