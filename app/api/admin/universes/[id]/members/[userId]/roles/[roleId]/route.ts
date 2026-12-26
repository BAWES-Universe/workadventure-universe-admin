import { NextRequest, NextResponse } from 'next/server';
import { lockedRooms, RESTRICTED_ROOMS } from '@/lib/room-entry';
import { prisma } from '@/lib/db';
import { EVERYONE_KEY, MEMBER_KEY, syncWorldMembers } from '@/lib/roles';
import { CLOSED_ROOM_SELECT, hiddenFrom, peopleInsideRooms, turnAwayAfterRoleChange, whoCannotStay } from '@/lib/room-turn-away';
import { allows, isAdministratorRole, ranksAbove, reachOf, scopeChange, type Access } from '@/lib/role-access';
import { badRequest, checkScope, failed, needs, scopeSchema, universeContext } from '@/lib/universe-route';
import { notifyRoleGiven } from '@/lib/push-messages';
import { endOfferIfLeft } from '@/lib/ownership-offer-ends';

type Params = { params: Promise<{ id: string; userId: string; roleId: string }> };

async function load(universeId: string, userId: string, roleId: string, ownerId: string) {
  const [role, member] = await Promise.all([
    prisma.role.findFirst({ where: { id: roleId, universeId } }),
    prisma.universeMember.findUnique({
      where: { universeId_userId: { universeId, userId } },
      include: { roles: { include: { role: { select: { position: true } } } } },
    }),
  ]);
  const given = member?.roles.find((row) => row.roleId === roleId) ?? null;
  // The owner is above every role, so only they (or a super admin) change their roles
  const theirHighest = userId === ownerId ? Infinity : Math.max(1, ...(member?.roles ?? []).map((row) => row.role.position));
  return { role, member, given, theirHighest };
}

/** Like Discord: someone else's roles are changed only from above them. Your own roles below yours are yours to change. */
function outranks(access: Access, userId: string, viewerId: string, theirHighest: number) {
  return access.full || userId === viewerId || theirHighest < access.highest;
}

// PUT /api/admin/universes/[id]/members/[userId]/roles/[roleId] - Give someone a role, or change where it works
export async function PUT(request: NextRequest, { params }: Params) {
  try {
    const { id, userId, roleId } = await params;
    const context = await universeContext(request, id);
    if (!context.ok) return context.response;
    const { access, universe, user } = context;

    const { role, member, given, theirHighest } = await load(id, userId, roleId, universe.ownerId);
    if (!role) return NextResponse.json({ error: 'Role not found' }, { status: 404 });
    if (!member) return NextResponse.json({ error: 'Member not found' }, { status: 404 });
    if (role.key === MEMBER_KEY || role.key === EVERYONE_KEY) return badRequest('Everyone who joined has this role');
    if (!ranksAbove(access, role)) return needs('a role above this one');
    if (!outranks(access, userId, user.id, theirHighest)) return needs('a role above theirs');

    const scope = scopeSchema.parse(await request.json());
    const invalid = checkScope(scope, access.worldIds);
    if (invalid) return badRequest(invalid);
    // A role works only where they are a member. "All worlds" on someone limited to some worlds makes them a member of
    // every world, private ones too: like a Slack org admin adding someone, that is for whoever may add people everywhere.
    const widening = !member.allWorlds && scope.allWorlds;
    if (widening && !allows(access, 'INVITE_AND_REMOVE', { allWorlds: true })) return needs('Invite and remove people in every world');
    if (!member.allWorlds && !scope.allWorlds && scope.worldIds.some((worldId) => !member.worldIds.includes(worldId))) {
      return badRequest('They are not a member of every world picked');
    }
    if (isAdministratorRole(role) && !scope.allWorlds) return badRequest('Administrator works in every world');
    if (!allows(access, 'GIVE_ROLES', scopeChange(given, scope))) return needs('Give roles in every world this changes');

    // The widening and the role go in together, or neither does. Tapping back to some worlds later limits only the role.
    await prisma.$transaction(async (tx) => {
      if (widening) await tx.universeMember.update({ where: { id: member.id }, data: { allWorlds: true, worldIds: [] } });
      await tx.universeMemberRole.upsert({
        where: { memberId_roleId: { memberId: member.id, roleId } },
        create: { memberId: member.id, roleId, ...scope },
        update: scope,
      });
      await syncWorldMembers(tx, id, userId);
    });
    // A new role for someone else; changing where a role works, or your own roles, says nothing
    if (!given && userId !== user.id) notifyRoleGiven({ id: userId }, universe, role.name);
    // A role now given in fewer worlds can close a room to somebody inside it
    await turnAwayAfterRoleChange({ universeId: id });
    return NextResponse.json({ given: { roleId, ...scope } });
  } catch (error) {
    return failed(error, 'give role');
  }
}

/**
 * GET .../roles/[roleId] - the rooms this person is in right now and would have to leave if the role were taken from
 * them. Asked before removing it, by whoever may remove it; nothing is changed.
 */
export async function GET(request: NextRequest, { params }: Params) {
  try {
    const { id, userId, roleId } = await params;
    const context = await universeContext(request, id);
    if (!context.ok) return context.response;
    const { access, universe, user } = context;

    const { role, member, given, theirHighest } = await load(id, userId, roleId, universe.ownerId);
    if (!role || !member || !given) return NextResponse.json({ error: 'They do not have this role' }, { status: 404 });
    if (!ranksAbove(access, role)) return needs('a role above this one');
    if (!outranks(access, userId, user.id, theirHighest)) return needs('a role above theirs');
    // `keepWorlds`: the role only stops working elsewhere, so rooms in these worlds are not affected
    const keep = new URL(request.url).searchParams.get('keepWorlds')?.split(',').filter(Boolean) ?? [];
    // What it tells is where this person is, so it takes the same right as the change it is asked for
    const change = keep.length > 0 ? scopeChange(given, { allWorlds: false, worldIds: keep }) : reachOf(given);
    if (!allows(access, 'GIVE_ROLES', change)) return needs('Give roles in every world this changes');
    // Keeping the worlds it already works in closes nothing, and nobody is looked up to say so
    if (!change.allWorlds && change.worldIds.length === 0) return NextResponse.json({ rooms: [], others: 0 });

    // Someone who doesn't share where they are with the asker is not placed for them
    if ((await hiddenFrom(user.id, [userId])).has(userId)) return NextResponse.json({ rooms: [], others: 0 });
    const person = await prisma.user.findUnique({ where: { id: userId }, select: { uuid: true, email: true } });
    const rooms = person
      ? await prisma.room.findMany({
          where: { ...RESTRICTED_ROOMS, world: { universeId: id, ...(keep.length > 0 ? { id: { notIn: keep } } : {}) } },
          select: CLOSED_ROOM_SELECT,
          orderBy: { name: 'asc' },
        })
      : [];
    const inside = await peopleInsideRooms(rooms);
    const closing = await Promise.all(
      rooms.map(async (room) => {
        const here = inside?.get(room.id)?.filter((id) => id === person?.uuid || id === person?.email) ?? [];
        return (await whoCannotStay(room, here, roleId)).length > 0 ? room : null;
      }),
    );
    const leaving = closing.filter((room): room is NonNullable<typeof room> => room !== null);
    // A room the asker may not see is counted, not named
    const unseen = leaving.length > 0 ? await lockedRooms(user, { id: { in: leaving.map((room) => room.id) } }) : new Set<string>();
    return NextResponse.json({
      rooms: leaving.filter((room) => !unseen.has(room.id)).map((room) => room.name),
      others: unseen.size,
    });
  } catch (error) {
    return failed(error, 'check the role');
  }
}

// DELETE /api/admin/universes/[id]/members/[userId]/roles/[roleId] - Take a role away
export async function DELETE(request: NextRequest, { params }: Params) {
  try {
    const { id, userId, roleId } = await params;
    const context = await universeContext(request, id);
    if (!context.ok) return context.response;
    const { access, universe, user } = context;

    const { role, member, given, theirHighest } = await load(id, userId, roleId, universe.ownerId);
    if (!role || !member || !given) return NextResponse.json({ error: 'They do not have this role' }, { status: 404 });
    if (!ranksAbove(access, role)) return needs('a role above this one');
    if (!outranks(access, userId, user.id, theirHighest)) return needs('a role above theirs');
    if (!allows(access, 'GIVE_ROLES', reachOf(given))) return needs('Give roles in every world this role works in');

    const announce = await prisma.$transaction(async (tx) => {
      await tx.universeMemberRole.delete({ where: { id: given.id } });
      // Someone left in no world at all is no longer in the universe
      const left = await tx.universeMemberRole.count({ where: { memberId: member.id } });
      if (left === 0 && !member.allWorlds && member.worldIds.length === 0) {
        await tx.universeMember.delete({ where: { id: member.id } });
      }
      await syncWorldMembers(tx, id, userId);
      // Out of the universe altogether: an ownership offer to them ends (#820), and people are told once this commits
      return endOfferIfLeft(tx, id, userId);
    });
    await announce?.();
    await turnAwayAfterRoleChange({ universeId: id });
    return NextResponse.json({ success: true });
  } catch (error) {
    return failed(error, 'take role away');
  }
}
