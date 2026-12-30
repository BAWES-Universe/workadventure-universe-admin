import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { coversWorld } from '@/lib/roles';
import { inviteRefusal } from '@/lib/invite-grant';
import { allows, invitationReach, reachOf, worldsAllowing, type Access } from '@/lib/role-access';
import { SYSTEM_USER_EMAIL } from '@/lib/system-user';
import { withWokas } from '@/lib/woka-avatar';
import { badRequest, failed, scopeSchema, seesHiddenRoles, universeContext } from '@/lib/universe-route';
import { notifyInvitation } from '@/lib/push-messages';

const inviteSchema = z.object({
  userId: z.string().uuid(),
  /** Roles on top of Member, which everyone who joins has. */
  roleIds: z.array(z.string().uuid()).max(50).default([]),
  worlds: scopeSchema,
  message: z.string().trim().max(500).optional(),
});

// POST /api/admin/universes/[id]/invitations - Invite someone to the universe: some worlds or all, with roles
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const context = await universeContext(request, id);
    if (!context.ok) return context.response;
    const { access, universe, user } = context;

    const data = inviteSchema.parse(await request.json());
    const { worlds } = data;
    const roleIds = [...new Set(data.roleIds)];
    const refusal = await inviteRefusal(prisma, id, access, roleIds, worlds);
    if (refusal) return NextResponse.json({ error: refusal.error }, { status: refusal.status });

    const invitee = await prisma.user.findUnique({ where: { id: data.userId }, select: { id: true, email: true } });
    if (!invitee || invitee.email === SYSTEM_USER_EMAIL) return NextResponse.json({ error: 'User not found' }, { status: 404 });
    if (invitee.id === universe.ownerId) return badRequest('The owner already has everything');

    const member = await prisma.universeMember.findUnique({
      where: { universeId_userId: { universeId: id, userId: invitee.id } },
      select: { allWorlds: true, worldIds: true },
    });
    const covered = member && (member.allWorlds || (!worlds.allWorlds && worlds.worldIds.every((worldId) => coversWorld(member, worldId))));
    if (covered) return badRequest('They are already a member there. Give roles on their page.');

    const pending = await prisma.membershipInvitation.findFirst({
      where: { invitedUserId: invitee.id, status: 'pending', OR: [{ universeId: id }, { world: { universeId: id } }] },
      select: { id: true },
    });
    if (pending) return badRequest('They already have an invitation to this universe');

    // world_id stays the first world picked, for the screens that show one world
    const worldId = worlds.allWorlds ? access.worldIds[0] : worlds.worldIds[0];
    const fields = {
      invitedByUserId: user.id,
      status: 'pending',
      tags: [],
      universeId: id,
      roleIds,
      allWorlds: worlds.allWorlds,
      worldIds: worlds.worldIds,
      message: data.message || null,
      invitedAt: new Date(),
      respondedAt: null,
    };
    // A cancelled or turned-down invitation to the same world is sent again, as the world invite does
    const earlier = await prisma.membershipInvitation.findFirst({
      where: { worldId, invitedUserId: invitee.id, status: { in: ['cancelled', 'rejected'] } },
      orderBy: { invitedAt: 'desc' },
      select: { id: true },
    });
    const invitation = earlier
      ? await prisma.membershipInvitation.update({ where: { id: earlier.id }, data: fields })
      : await prisma.membershipInvitation.create({ data: { ...fields, worldId, invitedUserId: invitee.id } });
    notifyInvitation(invitee, universe);

    return NextResponse.json(
      {
        invitation: {
          id: invitation.id,
          userId: invitee.id,
          roleIds,
          worlds,
          status: invitation.status,
          invitedAt: invitation.invitedAt,
        },
      },
      { status: 201 },
    );
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'P2002') {
      return badRequest('They already have an invitation to this universe');
    }
    return failed(error, 'invite');
  }
}

/** An expired email invitation stays listed this long, so it can be sent again. */
const EXPIRED_SHOWN_MS = 30 * 24 * 60 * 60 * 1000;

/** The universe's waiting email invitations. Whether an address has an account, or opened its link, is never said. */
async function emailInvitationRows(universeId: string, access: Access, seesHidden: boolean, after: ReturnType<typeof afterCursor>) {
  const now = new Date();
  const waiting = { universeId, status: 'pending', expiresAt: { gt: new Date(now.getTime() - EXPIRED_SHOWN_MS) } };
  const [page, emailTotal] = await Promise.all([
    prisma.emailInvitation.findMany({
      where: after ? { AND: [waiting, { OR: [{ sentAt: { lt: after.time } }, { sentAt: after.time, id: { lt: after.id } }] }] } : waiting,
      include: { invitedBy: { select: { id: true, name: true } } },
      orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
      // One more than shown tells whether there is a next page
      take: LISTED + 1,
    }),
    prisma.emailInvitation.count({ where: waiting }),
  ]);
  const rows = page.slice(0, LISTED);
  const last = rows[rows.length - 1];
  const nextEmailCursor = page.length > LISTED ? cursorOf({ invitedAt: last.sentAt, id: last.id }) : null;
  const named = [...new Set(rows.flatMap((row) => row.roleIds))];
  const hidden =
    seesHidden || named.length === 0
      ? new Set<string>()
      : new Set((await prisma.role.findMany({ where: { universeId, showBadge: false, id: { in: named } }, select: { id: true } })).map((role) => role.id));
  const emailInvitations = rows.map((row) => ({
    id: row.id,
    email: row.email,
    invitedBy: { userId: row.invitedBy.id, name: row.invitedBy.name },
    sentAt: row.sentAt,
    expiresAt: row.expiresAt,
    expired: row.expiresAt <= now,
    deliveryFailed: !!row.deliveryFailedAt,
    roleIds: row.roleIds.filter((roleId) => !hidden.has(roleId)),
    worlds: { allWorlds: row.allWorlds, worldIds: row.worldIds },
    canCancel: allows(access, 'INVITE_AND_REMOVE', reachOf(row)),
  }));
  return { emailInvitations, emailTotal, nextEmailCursor };
}

/** The most invitations listed at once, newest first; the rest come with `cursor`. */
const LISTED = 200;

/** Where the next page starts: the last invitation of this one. Equal times are told apart by id, so pages never skip or repeat. */
const cursorOf = (row: { invitedAt: Date; id: string }) => Buffer.from(`${row.invitedAt.toISOString()}|${row.id}`).toString('base64url');
function afterCursor(cursor: string | null) {
  if (!cursor) return null;
  const [time, id] = Buffer.from(cursor, 'base64url').toString().split('|');
  const invitedAt = new Date(time);
  if (!id || Number.isNaN(invitedAt.getTime())) return undefined;
  return { time: invitedAt, id };
}

// GET /api/admin/universes/[id]/invitations - Invitations still waiting for an answer, newest first, 200 at a time (`cursor`
// asks for the next 200). Anyone who may invite and remove people in some world sees every one of the universe's pending
// invitations, whoever sent them and however many worlds they name, so the people who run a universe all see the same list.
// Each one says whether this viewer may take it back (Invite and remove in every world it names). For everyone else the
// list is empty.
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const context = await universeContext(request, id);
    if (!context.ok) return context.response;
    const { access } = context;

    const where = worldsAllowing(access, 'INVITE_AND_REMOVE');
    const noEmails = { emailInvitations: [], emailTotal: 0, nextEmailCursor: null };
    if (where !== 'all' && where.length === 0) return NextResponse.json({ invitations: [], canCancel: false, total: 0, nextCursor: null, ...noEmails });

    const cursor = request.nextUrl.searchParams.get('cursor');
    const place = afterCursor(cursor);
    const emailPlace = afterCursor(request.nextUrl.searchParams.get('emailCursor'));
    if (place === undefined || emailPlace === undefined) return badRequest('That is not a place in the list');
    // The next page of invitations by email, on its own
    if (emailPlace) return NextResponse.json(await emailInvitationRows(id, access, seesHiddenRoles(access), emailPlace));
    const after = place && { OR: [{ invitedAt: { lt: place.time } }, { invitedAt: place.time, id: { lt: place.id } }] };

    const query = {
      include: {
        // Never the invitee's email: they may not have shared it, and a name is all the list needs
        invitedUser: { select: { id: true, name: true } },
        invitedBy: { select: { id: true, name: true } },
      },
      orderBy: [{ invitedAt: 'desc' as const }, { id: 'desc' as const }],
    };
    const inUniverse = { status: 'pending', OR: [{ universeId: id }, { world: { universeId: id } }] };
    const [page, total, theirs] = await Promise.all([
      // One more than shown tells whether there is a next page
      prisma.membershipInvitation.findMany({ ...query, where: after ? { AND: [inUniverse, after] } : inUniverse, take: LISTED + 1 }),
      prisma.membershipInvitation.count({ where: inUniverse }),
      // On the first page, someone who may invite only in some worlds also gets the newest 200 they can take back: ones that
      // name no world beyond theirs (the rule cancelling uses, and a deleted world asks for nothing). An invitation's first
      // world is always one it gives, so it is theirs too. More than 200 newer invitations elsewhere, or in theirs and
      // others' together, never push out the ones they can take back. The pages after it reach every other one.
      where === 'all' || cursor
        ? Promise.resolve([])
        : prisma.membershipInvitation.findMany({
            ...query,
            where: { ...inUniverse, allWorlds: false, worldId: { in: where }, NOT: { worldIds: { hasSome: access.worldIds.filter((worldId) => !where.includes(worldId)) } } },
            take: LISTED,
          }),
    ]);
    const newest = page.slice(0, LISTED);
    const nextCursor = page.length > LISTED ? cursorOf(newest[newest.length - 1]) : null;
    const seen = new Set<string>();
    const rows = [...newest, ...theirs]
      .filter((row) => !seen.has(row.id) && !!seen.add(row.id))
      .sort((a, b) => b.invitedAt.getTime() - a.invitedAt.getTime());
    // A role whose badge is off is named only to people who give or manage roles, as on the members and roles screens
    const named = [...new Set(rows.flatMap((row) => row.roleIds))];
    const hidden =
      seesHiddenRoles(access) || named.length === 0
        ? new Set<string>()
        : new Set((await prisma.role.findMany({ where: { universeId: id, showBadge: false, id: { in: named } }, select: { id: true } })).map((role) => role.id));
    const invitations = rows.map((row) => ({
      id: row.id,
      userId: row.invitedUser.id,
      name: row.invitedUser.name,
      invitedBy: { userId: row.invitedBy.id, name: row.invitedBy.name },
      invitedAt: row.invitedAt,
      roleIds: row.roleIds.filter((roleId) => !hidden.has(roleId)),
      // An invitation from before roles names one world and a tag: they join as a Member there
      worlds: row.universeId ? { allWorlds: row.allWorlds, worldIds: row.worldIds } : { allWorlds: false, worldIds: [row.worldId] },
      tags: row.tags,
      // The rule that cancelling uses, so the button shows only where it will work
      canCancel: allows(access, 'INVITE_AND_REMOVE', invitationReach(row)),
    }));
    return NextResponse.json({
      invitations: await withWokas(invitations),
      canCancel: invitations.some((invitation) => invitation.canCancel),
      total,
      nextCursor,
      // The newest invitations by email come with the first page; `emailCursor` asks for the older ones
      ...(cursor ? noEmails : await emailInvitationRows(id, access, seesHiddenRoles(access), null)),
    });
  } catch (error) {
    return failed(error, 'list invitations');
  }
}
