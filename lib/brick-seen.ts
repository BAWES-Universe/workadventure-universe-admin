import { prisma } from '@/lib/db';
import { orderedPair } from '@/lib/friends';
import { bansCoveringWorld } from '@/lib/moderation';
import { isTakenOff, standingMeeting } from '@/lib/brick-met';
import { whereIsBrick, type Place } from '@/lib/brick-visit';
import { mayReadRoomBots } from '@/lib/bot-room-access';
import { decideBotAccess } from '@/lib/bot-access';
import { ADMIN_KEY, worldAccessFor } from '@/lib/roles';
import { has } from '@/lib/permissions';

/**
 * Which of a person's own Bricks someone else may already see: only those appear on the person's page (Khalid, 31 Dec 2026). A page never
 * opens a room: the Brick must be in a room this person may read, or they have met and may still write to it.
 */

// GitHub's default page size for a list: https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api
export const BRICKS_ON_A_PAGE = 30;

export interface SeenBrick {
  id: string;
  name: string;
  look?: string;
  line?: string;
}

async function blocked(a: string, b: string): Promise<boolean> {
  const [block, pair] = await Promise.all([
    prisma.playerBlock.findFirst({ where: { OR: [{ blockerId: a, blockedId: b }, { blockerId: b, blockedId: a }] }, select: { blockerId: true } }),
    prisma.friendship.findUnique({ where: { user1Id_user2Id: orderedPair(a, b) }, select: { status: true } }),
  ]);
  return !!block || pair?.status === 'blocked';
}

async function roomVisible(place: Omit<Place, 'roomUrl'>, userId: string) {
  return (await mayReadRoomBots(place.room, userId)) && !(await prisma.ban.findFirst({
    where: { AND: [bansCoveringWorld(place.room.world), { userId }] }, select: { id: true },
  }));
}

// checkBotAccess('dm') also records a meeting. Looking at a page must never create or extend one.
async function metAndMayWrite(id: string, viewer: string) {
  const met = await standingMeeting(id, viewer);
  if (!met) return false;
  if (!met.place) return true; // A standing meeting whose room is gone. Universe-wide bans are checked by the caller.
  if (!(await roomVisible(met.place, viewer))) return false;
  const { id: worldId, universeId } = met.place.room.world;
  const member = await prisma.worldMember.findUnique({ where: { userId_worldId: { userId: viewer, worldId } }, select: { tags: true } });
  const worldTags = member?.tags ?? [];
  const { roles, permissions } = await worldAccessFor({ userId: viewer, universeId, worldId, worldTags });
  return decideBotAccess({
    action: 'dm', botName: '', signedIn: true, passes: false, permissions, canSeeRoom: true,
    isAdmin: has(permissions, 'ADMINISTRATOR') || roles.some((role) => role.key === ADMIN_KEY) || worldTags.includes(ADMIN_KEY),
  }).allowed;
}

async function seen(id: string, viewer: string): Promise<boolean> {
  if (await isTakenOff(id, viewer)) return false;
  const here = await whereIsBrick(id, null);
  if (here && await roomVisible(here.place, viewer)) return true;
  if (here?.kind === 'home') {
    const visiting = await whereIsBrick(id, null, new Date(), 'visiting');
    if (visiting && await roomVisible(visiting.place, viewer)) return true;
  }
  return !here && await metAndMayWrite(id, viewer);
}

/** The owner's Bricks as `viewerId` may see them, newest last. The owner sees every one of their own. */
export async function bricksSeenBy(ownerId: string, viewerId: string): Promise<SeenBrick[]> {
  const own = ownerId === viewerId;
  if (!own) {
    if (await blocked(viewerId, ownerId)) return [];
    if (await prisma.ban.findFirst({
      where: { userId: { in: [viewerId, ownerId] }, isActive: true, worldId: null, universeId: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
      select: { id: true },
    })) return [];
  }
  const rows = await prisma.bot.findMany({
    where: { ownerId, roomId: null, deletedAt: null, ...(own ? {} : { enabled: true }) },
    select: { id: true, name: true, description: true, characterTextureId: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: BRICKS_ON_A_PAGE,
  });
  const out: SeenBrick[] = [];
  // One at a time: each answer reads several tables, and a page must not take every database connection
  for (const bot of rows) {
    if (!own && !(await seen(bot.id, viewerId))) continue;
    out.push({
      id: bot.id, name: bot.name,
      ...(bot.characterTextureId ? { look: bot.characterTextureId } : {}),
      ...(bot.description ? { line: bot.description } : {}),
    });
  }
  return out;
}
