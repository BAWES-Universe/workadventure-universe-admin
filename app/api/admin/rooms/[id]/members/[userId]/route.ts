import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { accessDetailFor, forbiddenResponse, getViewer, unauthorizedResponse, type Viewer } from '@/lib/access-scope';
import { accessFor, worldsAllowing } from '@/lib/role-access';
import { EVERYONE_KEY, MEMBER_KEY } from '@/lib/roles';
import { canSeeWorld } from '@/lib/room-visibility';
import { seesHiddenRoles } from '@/lib/universe-route';

export const dynamic = 'force-dynamic';

/** A null world asks whether they invite in any world of the universe. */
async function mayInvite(user: { id: string }, universeId: string, worldId: string | null): Promise<boolean> {
  // As in the invitation route: the owner, or a role that invites in this world. Being a super admin adds nothing.
  const access = await accessFor(prisma, universeId, { id: user.id });
  if (!access) return false;
  const worlds = worldsAllowing(access, 'INVITE_AND_REMOVE');
  return worlds === 'all' || (worldId === null ? worlds.length > 0 : worlds.includes(worldId));
}

/** Role keys this viewer may be told: a hidden badge is only for people who change or give roles, and for yourself. */
async function shownTags(viewer: Viewer, universeId: string, userId: string, tags: string[]): Promise<string[]> {
  if (viewer.kind !== 'user' || viewer.user.id === userId || tags.every((tag) => tag === MEMBER_KEY)) return tags;
  const hidden = await prisma.role.findMany({
    where: { universeId, showBadge: false, key: { in: tags, notIn: [MEMBER_KEY, EVERYONE_KEY] } },
    select: { key: true },
  });
  if (hidden.length === 0) return tags;
  const access = await accessFor(prisma, universeId, viewer.user);
  return access && seesHiddenRoles(access) ? tags : tags.filter((tag) => !hidden.some((role) => role.key === tag));
}

/** The roles held in the worlds this viewer can see: a universe card never names one held only in a world hidden from them. */
async function tagsInSight(
  viewer: Viewer,
  universe: { isPublic: boolean; ownerId: string },
  universeId: string,
  memberships: { tags: string[]; worldId: string; world: { isPublic: boolean } }[],
): Promise<string[]> {
  const who = viewer.kind === 'user' ? viewer.user : null;
  let seen = memberships;
  const hidden = who && memberships.some((membership) => !canSeeWorld({ id: membership.worldId, isPublic: membership.world.isPublic, universe }, who, new Set()));
  if (hidden) {
    const own = await prisma.worldMember.findMany({ where: { userId: who.id, world: { universeId } }, select: { worldId: true } });
    const mine = new Set(own.map((membership) => membership.worldId));
    seen = memberships.filter((membership) => canSeeWorld({ id: membership.worldId, isPublic: membership.world.isPublic, universe }, who, mine));
  }
  return [...new Set(seen.flatMap((membership) => membership.tags))];
}

/**
 * Current membership, for a visitor card. Visit-time tags can be out of date. Judged on the room's world, or with
 * `?scope=universe` (a universe page's card) on the whole universe, where being in any of its worlds counts.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string; userId: string }> }) {
  try {
    const viewer = await getViewer(request);
    if (!viewer) return unauthorizedResponse();
    const { id, userId } = await params;
    // The same people who may identify visitors may inspect their membership.
    if ((await accessDetailFor(viewer, { roomId: id })) === 'minimal') return forbiddenResponse();
    const room = await prisma.room.findUnique({
      where: { id },
      select: { world: { select: { id: true, name: true, universeId: true, universe: { select: { ownerId: true, name: true, isPublic: true } } } } },
    });
    if (!room) return NextResponse.json({ error: 'Room not found' }, { status: 404 });
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { isGuest: true } });
    if (!user) return NextResponse.json({ error: 'User not found' }, { status: 404 });
    const worldId = room.world.id;
    const universeId = room.world.universeId;
    const wholeUniverse = request.nextUrl.searchParams.get('scope') === 'universe';
    const [memberships, inUniverse, invitation, canInvite] = await Promise.all([
      prisma.worldMember.findMany({
        where: wholeUniverse ? { userId, world: { universeId } } : { userId, worldId },
        select: { tags: true, worldId: true, world: { select: { isPublic: true } } },
      }),
      prisma.universeMember.findUnique({ where: { universeId_userId: { universeId, userId } }, select: { id: true } }),
      // Any pending invitation into this universe, including one sent the old way to another of its worlds, as the
      // invitation POST refuses a second one
      prisma.membershipInvitation.findFirst({
        where: { OR: [{ worldId }, { universeId }, { world: { universeId } }], invitedUserId: userId, status: 'pending' },
        select: { id: true },
      }),
      // Match the invitation POST: a session, and Invite and remove people in this world (from a role or as the owner).
      viewer.kind === 'user' ? mayInvite(viewer.user, universeId, wholeUniverse ? null : worldId) : false,
    ]);
    const owner = room.world.universe.ownerId === userId;
    const member = memberships.length > 0 || (wholeUniverse && !!inUniverse);
    // A card is for someone who has been here or belongs here. An account id alone tells nothing about anyone else.
    if (!owner && !inUniverse && memberships.length === 0 && !(await prisma.roomAccess.findFirst({ where: { universeId, userId }, select: { id: true } }))) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }
    return NextResponse.json({
      world: { id: worldId, name: room.world.name },
      universeId,
      universeName: room.world.universe.name,
      status: user.isGuest ? 'guest' : owner ? 'owner' : member ? 'member' : invitation ? 'invited' : 'none',
      // In the universe, through other worlds: the card says they are not in this world, not that they are not in it at all
      inUniverse: !!inUniverse,
      tags: await shownTags(viewer, universeId, userId, await tagsInSight(viewer, room.world.universe, universeId, memberships)),
      canInvite: canInvite && !user.isGuest && !owner && !member && !invitation,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('Error fetching room membership:', error);
    return NextResponse.json({ error: 'Failed to fetch membership' }, { status: 500 });
  }
}
