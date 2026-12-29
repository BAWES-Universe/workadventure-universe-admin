import { prisma } from '@/lib/db';
import { orderedPair } from '@/lib/friends';
import { bansCoveringWorld } from '@/lib/moderation';
import { isTakenOff, standingMeeting } from '@/lib/brick-met';
import { whereIsBrick, type Place } from '@/lib/brick-visit';
import { mayReadRoomBots } from '@/lib/bot-room-access';
import { decideBotAccess } from '@/lib/bot-access';
import { ADMIN_KEY, worldAccessFor } from '@/lib/roles';
import { has } from '@/lib/permissions';

// GitHub's default page size for a list. Every list on a page is one such page.
// https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api
export const PAGE = 30;

export type Visibility = 'visible' | 'friends' | 'onlyMe';
export const defaultVisibility: Visibility = 'visible';

export async function relation(a: string, b: string) {
  if (a === b) return 'self';
  const [block, pair] = await Promise.all([
    prisma.playerBlock.findFirst({
      where: { OR: [{ blockerId: a, blockedId: b }, { blockerId: b, blockedId: a }] }, select: { blockerId: true },
    }),
    prisma.friendship.findUnique({ where: { user1Id_user2Id: orderedPair(a, b) }, select: { status: true } }),
  ]);
  if (block || pair?.status === 'blocked') return 'blocked';
  return pair?.status === 'accepted' ? 'friends' : 'other';
}

type Location = Omit<Place, 'roomUrl'>;

async function roomVisible(place: Location, userId: string) {
  return (await mayReadRoomBots(place.room, userId)) && !(await prisma.ban.findFirst({
    where: { AND: [bansCoveringWorld(place.room.world), { userId }] }, select: { id: true },
  }));
}

async function metAndMayWrite(id: string, viewer: string) {
  // checkBotAccess('dm') also records a meeting. A profile view must never create or extend one.
  const met = await standingMeeting(id, viewer);
  if (!met) return false;
  if (!met.place) return true; // Standing meeting in a removed room. Global bans checked below.
  if (!(await roomVisible(met.place, viewer))) return false;
  const { id: worldId, universeId } = met.place.room.world;
  const member = await prisma.worldMember.findUnique({
    where: { userId_worldId: { userId: viewer, worldId } }, select: { tags: true },
  });
  const worldTags = member?.tags ?? [];
  const { roles, permissions } = await worldAccessFor({ userId: viewer, universeId, worldId, worldTags });
  return decideBotAccess({
    action: 'dm', botName: '', signedIn: true, passes: false, permissions, canSeeRoom: true,
    isAdmin: has(permissions, 'ADMINISTRATOR') || roles.some(r => r.key === ADMIN_KEY) || worldTags.includes(ADMIN_KEY),
  }).allowed;
}

const card = {
  id: true, name: true, ownerId: true, enabled: true, description: true, createdAt: true,
  characterTextureId: true, madeByBrickId: true, owner: { select: { name: true, isGuest: true } },
  brickPageSettings: { select: { visibility: true, hiddenSkills: true } },
} as const;

// Q1. All readers, including names in ancestry, credits and the person rollup, pass this gate.
// A share URL supplies only an ID. A friendship or a page setting never grants room access.
export async function pageAccess(id: string, viewer: string) {
  const bot = await prisma.bot.findFirst({ where: { id, roomId: null, deletedAt: null }, select: card });
  if (!bot?.ownerId || !bot.owner || bot.owner.isGuest) return null;
  const ownerId = bot.ownerId;
  const visibility = bot.brickPageSettings?.visibility ?? defaultVisibility;
  const own = viewer === ownerId;
  const grant = { bot, ownerId, own, visibility };
  if (own) return grant;
  if (!bot.enabled || (visibility !== 'visible' && visibility !== 'friends')) return null;
  const pair = await relation(viewer, ownerId);
  if (pair === 'blocked' || (visibility === 'friends' && pair !== 'friends')) return null;
  if (await prisma.ban.findFirst({
    where: { userId: { in: [viewer, ownerId] }, isActive: true, worldId: null, universeId: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] }, select: { id: true },
  })) return null;
  if (await isTakenOff(id, viewer)) return null;
  const here = await whereIsBrick(id, null);
  if (here && await roomVisible(here.place, viewer)) return grant;
  if (here?.kind === 'home') {
    const visiting = await whereIsBrick(id, null, new Date(), 'visiting');
    if (visiting && await roomVisible(visiting.place, viewer)) return grant;
  }
  return !here && await metAndMayWrite(id, viewer) ? grant : null;
}

export type Grant = NonNullable<Awaited<ReturnType<typeof pageAccess>>>;

// Never use a temporary visit, a meeting or someone's current location as the banner.
export async function home(id: string, viewer: string) {
  const here = await whereIsBrick(id, null, new Date(), 'home');
  if (!here || !(await roomVisible(here.place, viewer))) return undefined;
  const room = await prisma.room.findUnique({
    where: { id: here.roomId }, select: {
      slug: true, world: { select: { slug: true, universe: { select: { slug: true } } } },
      templateMap: { select: { previewImageUrl: true } },
    },
  });
  if (!room) return undefined;
  const path = [room.world.universe.slug, room.world.slug, room.slug].map(encodeURIComponent).join('/');
  const picture = room.templateMap?.previewImageUrl;
  return { url: '/@/' + path, ...(picture?.startsWith('https://') ? { picture } : {}) };
}
